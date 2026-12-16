#!/usr/bin/env node
/**
 * Seed tool_versions from the storefront catalog/community.yaml.
 *
 * Usage:
 *   ADMIN_TOKEN=... CATALOG_PATH=<storefront>/catalog/community.yaml node seed.js
 *   TOOL=oct-my-tool node seed.js     # only that tool's rows (one release)
 *   DRY_RUN=1 node seed.js            # print the rows, write nothing
 *
 * Reads the multi-doc YAML, extracts spec.versions[] from each CommunityTool,
 * and POSTs each version row to the OCTools Stats API. A row's deployURL and deploySHA256
 * are sent as deployUrl and deploySha256 (the API needs schema v7 for the sha), the tool's
 * spec.upstream as upstream with every row (null when it has none; schema v8), and its
 * spec.consolePlugin as consolePlugin with every row (null when it has none; schema v9).
 *
 * A row whose sha or upstream the API doesn't echo back (a worker older than 1.4 drops the
 * sha, older than 1.5 the upstream) counts as failed, so the run exits 1 instead of
 * reporting success. consolePlugin likewise, except against a worker older than 1.6 (no
 * consolePlugin in its answer) when the name is the tool id or null: those workers serve
 * the id, which is then right. A row the API refuses (400, for example an upstream with an
 * http URL or a consolePlugin with capitals) fails the same way; the API writes nothing for it.
 *
 * Refuses (exit 2, nothing written) when a row to seed carries an inline deployYAML: the
 * API has no such field, so storefronts syncing it would install the row's deployURL (or
 * generated manifests) instead of what the storefront's CI checked.
 */

const fs = require('fs');
const yaml = require('js-yaml');

const API = process.env.OCTOOLS_API || 'https://api.octools.net';
const TOKEN = process.env.ADMIN_TOKEN || '';
const CATALOG_PATH = process.env.CATALOG_PATH || '../oct-storefront/catalog/community.yaml';

const ONLY_TOOL = process.env.TOOL || '';
const DRY_RUN = !!process.env.DRY_RUN;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * spec.upstream as the worker stores and echoes it: the three keys in a fixed order, the
 * author trimmed. Used only to compare the echo with what was sent; the catalog's value
 * itself is sent, so the worker checks it as written. null when the tool has none.
 */
function upstreamKey(up) {
  if (up === null || up === undefined) return 'null';
  if (typeof up !== 'object' || Array.isArray(up)) return JSON.stringify(up);
  const { git, author, issues, ...rest } = up;
  return JSON.stringify({ git, author: typeof author === 'string' ? author.trim() : author, issues, ...rest });
}

/** "<tool> <version>" of each row to seed (TOOL, when set) that has a non-blank deployYAML. */
function inlineManifestRows(docs) {
  return docs
    .filter(doc => doc && doc.kind === 'CommunityTool' && (!ONLY_TOOL || doc.metadata?.name === ONLY_TOOL))
    .flatMap(doc => (doc.spec?.versions || [])
      .filter(v => typeof v?.deployYAML === 'string' && v.deployYAML.trim())
      .map(v => `${doc.metadata?.name} ${v.version}`));
}

async function main() {
  if (!TOKEN && !process.env.DRY_RUN) {
    console.error('ADMIN_TOKEN is required (the Worker secret); use DRY_RUN=1 to preview.');
    process.exit(2);
  }
  console.log(`Reading catalog from: ${CATALOG_PATH}`);
  const raw = fs.readFileSync(CATALOG_PATH, 'utf-8');

  const docs = yaml.loadAll(raw);
  const inline = inlineManifestRows(docs);
  if (inline.length) {
    console.error(`Refusing to seed rows with an inline deployYAML (the API can't carry it): ${inline.join(', ')}`);
    process.exit(2);
  }
  let total = 0;
  let success = 0;
  let failed = 0;

  for (const doc of docs) {
    if (!doc || doc.kind !== 'CommunityTool') continue;

    const toolId = doc.metadata?.name;
    const versions = doc.spec?.versions || [];
    const category = doc.spec?.category || null;
    const description = doc.spec?.description || null;
    const displayName = doc.spec?.displayName || null;
    const href = doc.spec?.href || null;
    const icon = doc.spec?.icon || null;
    const git = doc.spec?.git || null;
    // spec.security is sent with every row: an object sets it, null clears it.
    const security = doc.spec?.security && typeof doc.spec.security === 'object' ? doc.spec.security : null;
    // spec.upstream likewise (worker 1.5+): sent as the catalog has it, so the worker checks
    // the real value (400 when invalid); null clears a stale one.
    const upstream = doc.spec?.upstream ?? null;
    // spec.consolePlugin likewise (worker 1.6+): the name storefronts create and enable for
    // the plugin. Sent as the catalog has it (the worker refuses anything but a Kubernetes
    // name); null when the catalog has none, and the API then serves the tool id.
    const consolePlugin = doc.spec?.consolePlugin ?? null;

    if (ONLY_TOOL && toolId !== ONLY_TOOL) continue;
    if (!toolId || versions.length === 0) {
      console.log(`  Skipping ${toolId || '(unnamed)'}: no versions`);
      continue;
    }

    console.log(`\nTool: ${toolId} (${versions.length} version rows, category: ${category || 'none'})`);

    // The API stores one row per OpenShift minor (openshift is a string), so a
    // catalog row listing several minors fans out into several rows.
    const rows = versions.flatMap(v => (Array.isArray(v.openshift) ? v.openshift : [v.openshift]).map(o => ({ ...v, openshift: o })));

    for (const v of rows) {
      total++;
      const payload = {
        toolId,
        version: v.version,
        channel: v.channel || 'stable',
        openshift: String(v.openshift),
        image: v.image,
        gitRef: v.gitRef || null,
        deployUrl: v.deployURL || v.deployUrl || null, // catalog spells it deployURL
        // sha256 of the bytes at deployURL; sent with every row, so null clears a stale one.
        deploySha256: v.deploySHA256 || v.deploySha256 || null,
        category,
        description,
        displayName,
        href,
        icon,
        git,
        security,
        minStorefront: v.minStorefront ? String(v.minStorefront) : null,
        versionSecurity: v.security && typeof v.security === 'object' ? v.security : null,
        upstream,
        consolePlugin,
      };

      if (DRY_RUN) {
        console.log(`  (dry run) ${JSON.stringify({ toolId, version: payload.version, openshift: payload.openshift, image: payload.image, gitRef: payload.gitRef, deployUrl: payload.deployUrl, deploySha256: payload.deploySha256, minStorefront: payload.minStorefront, security: security ? 'declared' : 'none', upstream, consolePlugin })}`);
        continue;
      }

      // Throttle to avoid rate limiting (20 req/min)
      if (total > 1) await sleep(200);

      try {
        const res = await fetch(`${API}/v1/versions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${TOKEN}`,
          },
          body: JSON.stringify(payload),
        });

        const body = await res.json();
        // The worker (1.4+) echoes the stored sha. An older worker drops the field and still
        // answers 200, so a missing or different sha counts as a failure (exit 1).
        const storedSha = res.ok ? (body.deploySha256 ?? null) : null;
        // Likewise upstream (1.5+): the stored spec.upstream, null when the tool has none.
        // A 1.4 worker drops it, so a tool with an upstream fails; one without has nothing
        // to store and passes, as a row without a sha does.
        const storedUpstream = res.ok ? upstreamKey(body.upstream) : 'null';
        // Likewise consolePlugin (1.6+): the stored name, null when none is stored. A 1.6
        // worker always answers with the field, and it must be what was sent. An older one
        // leaves it out and serves the tool id: fine when that is the name (or none was
        // given), a failure otherwise, since its storefronts would enable the wrong plugin.
        const pluginEchoed = res.ok && body !== null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'consolePlugin');
        const pluginOk = pluginEchoed
          ? body.consolePlugin === payload.consolePlugin
          : payload.consolePlugin === null || payload.consolePlugin === toolId;
        if (res.ok && storedSha !== payload.deploySha256) {
          failed++;
          console.error(`  ✗ ${payload.version} ocp${payload.openshift}: sent deploySha256 ${payload.deploySha256}, the API stored ${storedSha} (is the worker older than 1.4?)`);
        } else if (res.ok && storedUpstream !== upstreamKey(payload.upstream)) {
          failed++;
          console.error(`  ✗ ${payload.version} ocp${payload.openshift}: sent upstream ${upstreamKey(payload.upstream)}, the API stored ${storedUpstream} (is the worker older than 1.5?)`);
        } else if (res.ok && !pluginOk) {
          failed++;
          console.error(pluginEchoed
            ? `  ✗ ${payload.version} ocp${payload.openshift}: sent consolePlugin ${JSON.stringify(payload.consolePlugin)}, the API stored ${JSON.stringify(body.consolePlugin)}`
            : `  ✗ ${payload.version} ocp${payload.openshift}: sent consolePlugin ${JSON.stringify(payload.consolePlugin)}, the API didn't store it and serves ${JSON.stringify(toolId)} (is the worker older than 1.6?)`);
        } else if (res.ok) {
          success++;
          console.log(`  ✓ ${payload.version} ocp${payload.openshift}`);
        } else {
          failed++;
          console.error(`  ✗ ${payload.version} ocp${payload.openshift}: ${body.error || res.statusText}`);
        }
      } catch (err) {
        failed++;
        console.error(`  ✗ ${payload.version} ocp${payload.openshift}: ${err.message}`);
      }
    }
  }

  console.log(`\nDone. Total: ${total}, Success: ${success}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
