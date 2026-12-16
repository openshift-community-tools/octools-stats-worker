/**
 * OCTools Stats API — Cloudflare Worker + D1
 *
 * Aggregates download counts and 5-star ratings for OpenShift Community Tools
 * extensions across all clusters.  No PII is collected; the only identifier is
 * a SHA-256 hash of the cluster UUID used for rating dedup.
 *
 * Endpoints:
 *   GET  /v1/stats              — aggregated stats for all tools
 *   POST /v1/stats/download     — increment download counter
 *   POST /v1/stats/rating       — upsert a cluster's rating
 *   DELETE /v1/stats/rating     — remove a cluster's rating
 *   GET  /v1/versions           — all tool versions grouped by tool_id
 *   GET  /v1/versions/:toolId   — versions for a single tool
 *   POST /v1/versions           — upsert a version row (admin-only)
 *   GET  /v1/catalog            — catalog format with stats + versions
 *   GET  /health                — health check
 *
 * Writes from storefronts (downloads, ratings) are accepted only for tool ids that
 * have published version rows, so the counters can't be filled with arbitrary ids.
 */

export interface Env {
  DB: D1Database;
  ADMIN_TOKEN: string;
  /**
   * Optional Workers Rate Limiting binding ([[ratelimits]] in wrangler.toml).
   * When bound, write limits are counted per Cloudflare location (shared by the
   * isolates there) instead of per isolate. Not a global limit.
   */
  WRITE_LIMITER?: RateLimit;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

function json(data: unknown, status = 200, cacheSeconds = 0): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
  if (cacheSeconds > 0) {
    headers['Cache-Control'] = `public, max-age=${cacheSeconds}`;
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(status: number, message: string): Response {
  return json({ error: message }, status);
}

const SHA256_RE = /^[a-f0-9]{64}$/i;
/** A deploy manifest's sha256: lowercase hex only, the form sha256sum prints and the catalog uses. */
const DEPLOY_SHA256_RE = /^[a-f0-9]{64}$/;
/** Catalog ids are Kubernetes names (DNS-1123 labels), e.g. oct-baremetal. */
const TOOL_ID_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/**
 * spec.consolePlugin: a lowercase RFC 1123 label of 1 to 63 characters. Storefronts name the
 * ConsolePlugin after it, and a plugin-only tool's Namespace and Deployment too, and enable
 * it in the console, so nothing else is ever stored or served.
 */
const CONSOLE_PLUGIN_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const CONSOLE_PLUGIN_MAX = 63;
const SEMVER_RE = /^v?\d+\.\d+\.\d+$/;
/** Same cap the storefront applies to unknown declaration keys. */
const SECURITY_MAX_BYTES = 16 * 1024;

/* spec.upstream: the same rules as the storefront (parseUpstream and isHttpsUrl in
 * src/utils/parse-tools.ts, step 7b of scripts/validate-catalog.sh). Keep them in step. */

/** Longest spec.upstream.author, in code points (the storefront's UPSTREAM_AUTHOR_MAX). */
const UPSTREAM_AUTHOR_MAX = 100;
const UPSTREAM_KEYS = ['git', 'author', 'issues'];
/**
 * Characters an author may not contain: controls (C0, DEL, C1) and invisible format
 * characters (soft hyphen, Arabic and Syriac format marks, the Mongolian vowel separator,
 * zero-width characters, bidi embeddings, overrides and isolates, word joiners, the BOM,
 * interlinear annotation, and tag characters), which can disguise or reorder what a tile
 * shows. A copy of the storefront's HIDDEN_CHARS.
 */
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc01\udc20-\udc7f]/;

/** Length in code points (a character outside the BMP counts once). */
const codePoints = (s: string) => s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '_').length;

/**
 * An https URL with a host and no credentials, without surrounding whitespace (the
 * storefront's isHttpsUrl; validate-catalog.sh also refuses the whitespace).
 */
function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v !== v.trim()) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && Boolean(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * spec.upstream checked and in its stored form `{ git, author, issues }` (author trimmed,
 * keys in that order), or the reason it is refused.
 */
function checkUpstream(v: unknown): { git: string; author: string; issues: string } | { error: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return { error: 'upstream must be an object with git, author and issues, or null' };
  }
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !UPSTREAM_KEYS.includes(k));
  if (extra.length) return { error: `upstream has unknown keys: ${extra.sort().join(', ')} (only git, author, issues)` };
  for (const key of ['git', 'issues'] as const) {
    if (!isHttpsUrl(o[key])) return { error: `upstream.${key} must be an https URL with a host and no credentials` };
  }
  const author = typeof o.author === 'string' ? o.author : '';
  const name = author.trim();
  if (!name || codePoints(name) > UPSTREAM_AUTHOR_MAX || HIDDEN_CHARS.test(author)) {
    return { error: `upstream.author must be a name of 1 to ${UPSTREAM_AUTHOR_MAX} characters, without control or invisible formatting characters` };
  }
  return { git: o.git as string, author: name, issues: o.issues as string };
}

/**
 * spec.upstream from seed.js, stored as JSON text: undefined when absent (keep the stored
 * value), null to clear, the JSON, or the message for a 400.
 */
function upstreamJson(v: unknown): string | null | undefined | { error: string } {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const up = checkUpstream(v);
  return 'error' in up ? up : JSON.stringify(up);
}

/**
 * A stored upstream column as the API serves it. It is checked again, so a value written
 * to D1 by hand that the storefront would drop is never served.
 */
function storedUpstream(text: string | null | undefined): { git: string; author: string; issues: string } | undefined {
  const v = parseJsonColumn(text ?? null);
  if (v === undefined) return undefined;
  const up = checkUpstream(v);
  return 'error' in up ? undefined : up;
}

const isConsolePlugin = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= CONSOLE_PLUGIN_MAX && CONSOLE_PLUGIN_RE.test(v);

/**
 * spec.consolePlugin from seed.js: undefined when absent (keep the stored value), null to
 * clear (the API then serves the tool id), the name, or the message for a 400. The value is
 * taken as sent, not trimmed: a name with spaces is refused, not repaired.
 */
function consolePluginValue(v: unknown): string | null | undefined | { error: string } {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!isConsolePlugin(v)) {
    return { error: `consolePlugin must be a Kubernetes name (1 to ${CONSOLE_PLUGIN_MAX} lowercase letters, digits and '-', starting and ending with a letter or digit) or null` };
  }
  return v;
}

/**
 * The console plugin name /v1/catalog serves for a tool: the stored one, checked again so a
 * value written to D1 by hand is never served unless it is a valid name, else the tool id
 * (what workers before 1.6 always served, and right for every tool whose plugin is its id).
 */
function servedConsolePlugin(id: string, stored: string | null | undefined): string {
  return isConsolePlugin(stored) ? stored : id;
}

/** True when toolId is well-formed and has at least one published version row. */
async function isKnownTool(db: D1Database, toolId: string): Promise<boolean> {
  if (!TOOL_ID_RE.test(toolId)) return false;
  const row = await db.prepare('SELECT 1 AS ok FROM tool_versions WHERE tool_id = ? LIMIT 1').bind(toolId).first<{ ok: number }>();
  return !!row;
}

/**
 * A security declaration from seed.js, stored as JSON text. Returns undefined when
 * absent, null to clear, or an error message.
 */
function securityJson(v: unknown): string | null | undefined | { error: string } {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return { error: 'security must be an object' };
  const text = JSON.stringify(v);
  if (text.length > SECURITY_MAX_BYTES) return { error: `security is larger than ${SECURITY_MAX_BYTES} bytes` };
  return text;
}

/**
 * deploySha256 from seed.js: undefined when absent (keep the stored value), null to clear,
 * the hash, or an error message. Only lowercase 64-hex is accepted, so stored values
 * compare byte for byte with what a client computes.
 */
function deploySha256Value(v: unknown): string | null | undefined | { error: string } {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string' || !DEPLOY_SHA256_RE.test(v)) {
    return { error: 'deploySha256 must be 64 lowercase hex characters or null' };
  }
  return v;
}

/**
 * The manifest URL and its sha256 as clients must take them: as a pair. A sha is
 * emitted only next to its URL; a URL without a sha (rows seeded before v7, or tools
 * that don't pin) is emitted alone.
 */
function deployPair(url: string | null, sha: string | null | undefined): { deployUrl: string | null; deploySHA256: string | null } {
  return { deployUrl: url || null, deploySHA256: url && sha ? sha : null };
}

/**
 * Reads a JSON object body. Each listed field must be a string, null or absent, so the
 * handlers' `body.x?.trim()` can't throw (a 500) on a number or an object. Returns the
 * body, or the message for a 400.
 */
async function readJsonBody<T>(request: Request, stringFields: readonly string[]): Promise<T | string> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return 'Invalid JSON body';
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'The body must be a JSON object';
  for (const name of stringFields) {
    const v = (body as Record<string, unknown>)[name];
    if (v !== undefined && v !== null && typeof v !== 'string') return `${name} must be a string`;
  }
  return body as T;
}

function parseJsonColumn(text: string | null): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/*  Rate limiters                                                     */
/* ------------------------------------------------------------------ */

const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_MAX = 20; // max writes per IP per minute
const ADMIN_FAIL_MAX = 10; // max failed admin auth attempts per IP per minute

/** In-memory fixed-window limiter. Per isolate, so only a fallback/extra layer. */
function makeLimiter(max: number) {
  const entries = new Map<string, { count: number; resetAt: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    // Drop expired entries now and then so the map can't grow without bound.
    if (entries.size > 10_000) {
      for (const [k, e] of entries) if (now > e.resetAt) entries.delete(k);
    }
    const entry = entries.get(key);
    if (!entry || now > entry.resetAt) {
      entries.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return false;
    }
    entry.count++;
    return entry.count > max;
  };
}

const isLocallyRateLimited = makeLimiter(RATE_LIMIT_MAX);

/**
 * Failed admin attempts per IP. Checked BEFORE the token, so a blocked IP can't
 * keep guessing (a right guess while blocked still gets 429), and only failures
 * count, so seed.js posting many rows isn't slowed down. Per isolate: put a
 * Cloudflare WAF rate-limiting rule on POST /v1/versions for a limit across isolates.
 */
const adminFailures = new Map<string, { count: number; resetAt: number }>();
function adminBlocked(ip: string): boolean {
  const e = adminFailures.get(ip);
  return !!e && Date.now() <= e.resetAt && e.count >= ADMIN_FAIL_MAX;
}
function recordAdminFailure(ip: string): void {
  const now = Date.now();
  if (adminFailures.size > 10_000) {
    for (const [k, e] of adminFailures) if (now > e.resetAt) adminFailures.delete(k);
  }
  const e = adminFailures.get(ip);
  if (!e || now > e.resetAt) adminFailures.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  else e.count++;
}

/**
 * Write rate limit: global when the WRITE_LIMITER binding is configured,
 * otherwise the per-isolate fallback (same limit as before).
 */
async function isRateLimited(ip: string, env: Env): Promise<boolean> {
  if (env.WRITE_LIMITER) {
    try {
      const { success } = await env.WRITE_LIMITER.limit({ key: ip });
      return !success;
    } catch {
      // Binding misconfigured or unavailable: fall back rather than fail open entirely.
    }
  }
  return isLocallyRateLimited(ip);
}

/* ------------------------------------------------------------------ */
/*  Auth helper                                                       */
/* ------------------------------------------------------------------ */

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
}

/**
 * Admin bearer token check. Fails closed when ADMIN_TOKEN is unset or empty, and
 * compares fixed-length digests in constant time so response timing doesn't leak
 * how much of a guess was right.
 */
async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected) return false;
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  const [a, b] = await Promise.all([sha256(token), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/*  Version types                                                     */
/* ------------------------------------------------------------------ */

interface ToolVersionRow {
  tool_id: string;
  version: string;
  channel: string;
  openshift: string;
  image: string;
  git_ref: string | null;
  deploy_url: string | null;
  deploy_sha256?: string | null;
  min_storefront?: string | null;
  security?: string | null;
  updated_at: string;
}

interface VersionEntry {
  version: string;
  channel: string;
  openshift: string;
  image: string;
  gitRef: string | null;
  deployUrl: string | null;
  /** sha256 of the bytes at deployUrl; null when the row has no URL or isn't pinned. */
  deploySHA256: string | null;
}

/* ------------------------------------------------------------------ */
/*  Handlers                                                          */
/* ------------------------------------------------------------------ */

/**
 * Returns stats in the PublicCatalog format expected by the storefront sidecar.
 * Now includes versions[] per extension, grouped by (tool_id, version, channel)
 * with openshift values collected into an array.
 */
async function handleGetCatalog(db: D1Database): Promise<Response> {
  const statsRows = await db
    .prepare('SELECT tool_id, downloads, category, description, display_name, href, icon, git, security, upstream, console_plugin FROM tools_stats')
    .all<{ tool_id: string; downloads: number; category: string | null; description: string | null; display_name: string | null; href: string | null; icon: string | null; git: string | null; security: string | null; upstream: string | null; console_plugin: string | null }>();

  const ratingRows = await db
    .prepare(
      `SELECT tool_id,
              COUNT(*) as rating_count,
              ROUND(AVG(stars), 2) as rating_avg
       FROM ratings
       GROUP BY tool_id`
    )
    .all<{ tool_id: string; rating_count: number; rating_avg: number }>();

  const versionRows = await db
    .prepare('SELECT tool_id, version, channel, openshift, image, git_ref, deploy_url, deploy_sha256, min_storefront, security FROM tool_versions ORDER BY tool_id, version, openshift')
    .all<ToolVersionRow>();

  interface CatalogToolEntry {
    downloads: number;
    ratingCount: number;
    ratingAvg: number;
    category: string | null;
    description: string | null;
    displayName: string | null;
    href: string | null;
    icon: string | null;
    git: string | null;
    security?: unknown;
    /** spec.upstream: a packaged upstream project's repository, author and issues URL. */
    upstream?: { git: string; author: string; issues: string };
    /** spec.consolePlugin as stored (null or absent: the tool id is served). */
    consolePlugin?: string | null;
  }
  const toolMap = new Map<string, CatalogToolEntry>();
  for (const row of statsRows.results) {
    toolMap.set(row.tool_id, {
      downloads: row.downloads, ratingCount: 0, ratingAvg: 0,
      category: row.category || null,
      description: row.description || null,
      displayName: row.display_name || null,
      href: row.href || null,
      icon: row.icon || null,
      git: row.git || null,
      security: parseJsonColumn(row.security),
      upstream: storedUpstream(row.upstream),
      consolePlugin: row.console_plugin,
    });
  }
  for (const row of ratingRows.results) {
    const existing = toolMap.get(row.tool_id);
    if (existing) {
      existing.ratingCount = row.rating_count;
      existing.ratingAvg = row.rating_avg;
    } else {
      toolMap.set(row.tool_id, {
        downloads: 0, ratingCount: row.rating_count, ratingAvg: row.rating_avg,
        category: null, description: null, displayName: null, href: null, icon: null, git: null,
      });
    }
  }

  // Group versions by (tool_id, version, channel) and collect openshift into arrays.
  // The first row of a group supplies the per-version fields: the first openshift in the
  // ORDER BY's string order (so "4.10" sorts before "4.9"). deployUrl and deploySHA256
  // both come from that one row, so they always pair even if the minors' rows were seeded
  // with different manifests; the version then publishes that row's pair for all minors.
  const versionsByTool = new Map<string, Map<string, { version: string; channel: string; openshift: string[]; image: string; gitRef: string | null; deployUrl: string | null; deploySHA256: string | null; minStorefront: string | null; security: unknown }>>();
  for (const row of versionRows.results) {
    if (!versionsByTool.has(row.tool_id)) {
      versionsByTool.set(row.tool_id, new Map());
    }
    const toolVersions = versionsByTool.get(row.tool_id)!;
    const key = `${row.version}|${row.channel}`;
    const existing = toolVersions.get(key);
    if (existing) {
      existing.openshift.push(row.openshift);
    } else {
      toolVersions.set(key, {
        version: row.version,
        channel: row.channel,
        openshift: [row.openshift],
        image: row.image,
        gitRef: row.git_ref,
        ...deployPair(row.deploy_url, row.deploy_sha256),
        minStorefront: row.min_storefront || null,
        security: parseJsonColumn(row.security || null),
      });
    }
    if (!toolMap.has(row.tool_id)) {
      toolMap.set(row.tool_id, {
        downloads: 0, ratingCount: 0, ratingAvg: 0,
        category: null, description: null, displayName: null, href: null, icon: null, git: null,
      });
    }
  }

  const extensions = Array.from(toolMap.entries()).map(([id, data]) => {
    const toolVersions = versionsByTool.get(id);
    const versions = toolVersions
      ? Array.from(toolVersions.values()).map(v => ({
          version: v.version,
          channel: v.channel,
          openshift: v.openshift,
          image: v.image,
          ...(v.gitRef ? { gitRef: v.gitRef } : {}),
          ...(v.deployUrl ? { deployUrl: v.deployUrl } : {}),
          ...(v.deployUrl && v.deploySHA256 ? { deploySHA256: v.deploySHA256 } : {}),
          ...(v.minStorefront ? { minStorefront: v.minStorefront } : {}),
          ...(v.security ? { security: v.security } : {}),
        }))
      : [];

    return {
      id,
      // spec.consolePlugin: the name storefronts create and enable for the tool's plugin.
      consolePlugin: servedConsolePlugin(id, data.consolePlugin),
      ...(data.category ? { category: data.category } : {}),
      ...(data.description ? { description: data.description } : {}),
      ...(data.displayName ? { displayName: data.displayName } : {}),
      ...(data.href ? { href: data.href } : {}),
      ...(data.icon ? { icon: data.icon } : {}),
      ...(data.git ? { git: data.git } : {}),
      ...(data.security ? { security: data.security } : {}),
      ...(data.upstream ? { upstream: data.upstream } : {}),
      downloads: data.downloads,
      rating: {
        average: data.ratingAvg,
        count: data.ratingCount,
      },
      versions,
    };
  });

  return json({
    extensions,
    generatedAt: new Date().toISOString(),
  }, 200, 300);
}

async function handleGetStats(db: D1Database): Promise<Response> {
  const statsRows = await db
    .prepare('SELECT tool_id, downloads FROM tools_stats')
    .all<{ tool_id: string; downloads: number }>();

  const ratingRows = await db
    .prepare(
      `SELECT tool_id,
              COUNT(*) as rating_count,
              ROUND(AVG(stars), 2) as rating_avg
       FROM ratings
       GROUP BY tool_id`
    )
    .all<{ tool_id: string; rating_count: number; rating_avg: number }>();

  const toolMap = new Map<string, { downloads: number; ratingCount: number; ratingAvg: number }>();

  for (const row of statsRows.results) {
    toolMap.set(row.tool_id, {
      downloads: row.downloads,
      ratingCount: 0,
      ratingAvg: 0,
    });
  }

  for (const row of ratingRows.results) {
    const existing = toolMap.get(row.tool_id);
    if (existing) {
      existing.ratingCount = row.rating_count;
      existing.ratingAvg = row.rating_avg;
    } else {
      toolMap.set(row.tool_id, {
        downloads: 0,
        ratingCount: row.rating_count,
        ratingAvg: row.rating_avg,
      });
    }
  }

  const tools: Record<string, { downloads: number; ratingCount: number; ratingAvg: number }> = {};
  for (const [id, data] of toolMap) {
    tools[id] = data;
  }

  return json({ tools, timestamp: new Date().toISOString() }, 200, 300);
}

async function handlePostDownload(request: Request, db: D1Database): Promise<Response> {
  const body = await readJsonBody<{ toolId?: string; clusterHash?: string }>(request, ['toolId', 'clusterHash']);
  if (typeof body === 'string') return errorResponse(400, body);

  const toolId = body.toolId?.trim();
  if (!toolId || !TOOL_ID_RE.test(toolId)) {
    return errorResponse(400, 'Missing or invalid toolId');
  }
  const clusterHash = body.clusterHash?.trim();
  if (clusterHash !== undefined && clusterHash !== '' && !SHA256_RE.test(clusterHash)) {
    return errorResponse(400, 'clusterHash must be a 64-character hex SHA-256 hash');
  }
  if (!(await isKnownTool(db, toolId))) {
    return errorResponse(404, 'Unknown toolId (no published versions)');
  }

  // Storefronts since 1.6.1 send their cluster hash: each cluster counts once per tool, so
  // re-adds, updates and repeated calls don't inflate the number. Older storefronts send no
  // hash and still count every call.
  if (clusterHash) {
    const first = await db
      .prepare('INSERT OR IGNORE INTO installs (tool_id, cluster_hash) VALUES (?, ?)')
      .bind(toolId, clusterHash.toLowerCase())
      .run();
    if (!first.meta || first.meta.changes !== 1) {
      return json({ ok: true, toolId, counted: false });
    }
  }

  await db
    .prepare(
      `INSERT INTO tools_stats (tool_id, downloads) VALUES (?, 1)
       ON CONFLICT(tool_id) DO UPDATE SET downloads = downloads + 1`
    )
    .bind(toolId)
    .run();

  return json({ ok: true, toolId, counted: true });
}

async function handlePostRating(request: Request, db: D1Database): Promise<Response> {
  const body = await readJsonBody<{ toolId?: string; clusterHash?: string; stars?: number }>(request, ['toolId', 'clusterHash']);
  if (typeof body === 'string') return errorResponse(400, body);

  const toolId = body.toolId?.trim();
  const clusterHash = body.clusterHash?.trim();
  const stars = body.stars;

  if (!toolId || !TOOL_ID_RE.test(toolId)) {
    return errorResponse(400, 'Missing or invalid toolId');
  }
  if (!clusterHash || !SHA256_RE.test(clusterHash)) {
    return errorResponse(400, 'clusterHash must be a 64-character hex SHA-256 hash');
  }
  if (typeof stars !== 'number' || stars < 1 || stars > 5 || !Number.isInteger(stars)) {
    return errorResponse(400, 'stars must be an integer between 1 and 5');
  }
  if (!(await isKnownTool(db, toolId))) {
    return errorResponse(404, 'Unknown toolId (no published versions)');
  }

  await db
    .prepare(
      `INSERT INTO ratings (tool_id, cluster_hash, stars, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(tool_id, cluster_hash)
       DO UPDATE SET stars = excluded.stars, updated_at = datetime('now')`
    )
    .bind(toolId, clusterHash, stars)
    .run();

  return json({ ok: true, toolId, stars });
}

async function handleDeleteRating(request: Request, db: D1Database): Promise<Response> {
  const body = await readJsonBody<{ toolId?: string; clusterHash?: string }>(request, ['toolId', 'clusterHash']);
  if (typeof body === 'string') return errorResponse(400, body);

  const toolId = body.toolId?.trim();
  const clusterHash = body.clusterHash?.trim();

  if (!toolId || !TOOL_ID_RE.test(toolId)) {
    return errorResponse(400, 'Missing or invalid toolId');
  }
  if (!clusterHash || !SHA256_RE.test(clusterHash)) {
    return errorResponse(400, 'Invalid clusterHash');
  }

  await db
    .prepare('DELETE FROM ratings WHERE tool_id = ? AND cluster_hash = ?')
    .bind(toolId, clusterHash)
    .run();

  return json({ ok: true, toolId });
}

/* ------------------------------------------------------------------ */
/*  Version handlers                                                  */
/* ------------------------------------------------------------------ */

async function handleGetVersions(db: D1Database): Promise<Response> {
  const rows = await db
    .prepare('SELECT tool_id, version, channel, openshift, image, git_ref, deploy_url, deploy_sha256, updated_at FROM tool_versions ORDER BY tool_id, version')
    .all<ToolVersionRow>();

  const versions: Record<string, VersionEntry[]> = {};
  for (const row of rows.results) {
    if (!versions[row.tool_id]) {
      versions[row.tool_id] = [];
    }
    versions[row.tool_id].push({
      version: row.version,
      channel: row.channel,
      openshift: row.openshift,
      image: row.image,
      gitRef: row.git_ref,
      ...deployPair(row.deploy_url, row.deploy_sha256),
    });
  }

  return json({ versions }, 200, 300);
}

async function handleGetVersionsByTool(db: D1Database, toolId: string): Promise<Response> {
  const rows = await db
    .prepare('SELECT tool_id, version, channel, openshift, image, git_ref, deploy_url, deploy_sha256, updated_at FROM tool_versions WHERE tool_id = ? ORDER BY version')
    .bind(toolId)
    .all<ToolVersionRow>();

  const versions: VersionEntry[] = rows.results.map(row => ({
    version: row.version,
    channel: row.channel,
    openshift: row.openshift,
    image: row.image,
    gitRef: row.git_ref,
    ...deployPair(row.deploy_url, row.deploy_sha256),
  }));

  return json({ toolId, versions }, 200, 300);
}

async function handlePostVersion(request: Request, db: D1Database, env: Env, ip: string): Promise<Response> {
  if (adminBlocked(ip)) {
    return errorResponse(429, 'Too many failed admin attempts. Try again later.');
  }
  if (!(await isAuthorized(request, env))) {
    recordAdminFailure(ip);
    return errorResponse(401, 'Unauthorized: invalid or missing admin token');
  }

  const body = await readJsonBody<{
    toolId?: string;
    version?: string;
    channel?: string;
    openshift?: string;
    image?: string;
    gitRef?: string;
    deployUrl?: string;
    /** sha256 of the bytes at deployUrl (64 lowercase hex), or null to clear it. */
    deploySha256?: unknown;
    category?: string;
    description?: string;
    displayName?: string;
    href?: string;
    icon?: string;
    git?: string;
    minStorefront?: string;
    /** spec.security of the tool (object), or null to clear it. */
    security?: unknown;
    /** versions[].security of this row (object), or null to clear it. */
    versionSecurity?: unknown;
    /** spec.upstream of the tool ({ git, author, issues }), or null to clear it. */
    upstream?: unknown;
    /** spec.consolePlugin of the tool (a Kubernetes name), or null to clear it. */
    consolePlugin?: unknown;
  }>(request, [
    'toolId', 'version', 'channel', 'openshift', 'image', 'gitRef', 'deployUrl',
    'category', 'description', 'displayName', 'href', 'icon', 'git', 'minStorefront',
  ]);
  if (typeof body === 'string') return errorResponse(400, body);

  const toolId = body.toolId?.trim();
  const version = body.version?.trim();
  const channel = body.channel?.trim() || 'stable';
  const openshift = body.openshift?.trim();
  const image = body.image?.trim();
  const gitRef = body.gitRef?.trim() || null;
  const deployUrl = body.deployUrl?.trim() || null;
  const category = body.category?.trim() || null;
  const description = body.description?.trim() || null;
  const displayName = body.displayName?.trim() || null;
  const href = body.href?.trim() || null;
  const icon = body.icon?.trim() || null;
  const git = body.git?.trim() || null;
  const minStorefront = body.minStorefront?.trim() || null;
  const security = securityJson(body.security);
  const versionSecurity = securityJson(body.versionSecurity);
  const deploySha256 = deploySha256Value(body.deploySha256);
  const upstream = upstreamJson(body.upstream);
  const consolePlugin = consolePluginValue(body.consolePlugin);

  if (!toolId || !TOOL_ID_RE.test(toolId)) {
    return errorResponse(400, 'Missing or invalid toolId (a DNS-1123 name such as oct-my-tool)');
  }
  if (minStorefront && !SEMVER_RE.test(minStorefront)) {
    return errorResponse(400, 'minStorefront must be a semver such as 1.6.0');
  }
  for (const [name, v] of [['security', security], ['versionSecurity', versionSecurity]] as const) {
    if (v && typeof v === 'object') return errorResponse(400, `${name}: ${v.error}`);
  }
  // Checked before anything is written, like every field: an invalid upstream changes nothing.
  if (upstream && typeof upstream === 'object') {
    return errorResponse(400, upstream.error);
  }
  if (consolePlugin && typeof consolePlugin === 'object') {
    return errorResponse(400, consolePlugin.error);
  }
  if (deploySha256 && typeof deploySha256 === 'object') {
    return errorResponse(400, deploySha256.error);
  }
  if (deploySha256 && !deployUrl) {
    return errorResponse(400, 'deploySha256 needs a deployUrl: it is the sha256 of the bytes at that URL');
  }
  if (!version) {
    return errorResponse(400, 'Missing version');
  }
  if (!openshift) {
    return errorResponse(400, 'Missing openshift');
  }
  if (!image) {
    return errorResponse(400, 'Missing image');
  }

  // Like the tool-level declaration: an object sets the row's security, null clears
  // it, and omitting versionSecurity leaves the stored value alone.
  const keepRowSecurity = body.versionSecurity === undefined;
  // deploySha256 works the same way, with one exception that keeps the pair honest: an
  // omitted sha is kept only while deploy_url is unchanged. A stored sha is the hash of
  // the old URL's bytes, so a new URL (or none) without a sha clears it.
  const keepDeploySha = deploySha256 === undefined;
  const stored = await db
    .prepare(
      `INSERT INTO tool_versions (tool_id, version, channel, openshift, image, git_ref, deploy_url, deploy_sha256, min_storefront, security, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(tool_id, version, openshift)
       DO UPDATE SET channel = excluded.channel, image = excluded.image,
                     git_ref = excluded.git_ref, deploy_url = excluded.deploy_url,
                     deploy_sha256 = ${keepDeploySha
                       ? 'CASE WHEN tool_versions.deploy_url IS excluded.deploy_url THEN tool_versions.deploy_sha256 ELSE NULL END'
                       : 'excluded.deploy_sha256'},
                     min_storefront = excluded.min_storefront,
                     security = ${keepRowSecurity ? 'tool_versions.security' : 'excluded.security'},
                     updated_at = datetime('now')
       RETURNING deploy_sha256`
    )
    .bind(toolId, version, channel, openshift, image, gitRef, deployUrl, (deploySha256 as string | null | undefined) ?? null, minStorefront, (versionSecurity as string | null | undefined) ?? null)
    .first<{ deploy_sha256: string | null }>();

  // The tool-level declaration is replaced whenever seed.js sends the field
  // (an object sets it, null clears it); omitting the field leaves it alone.
  if (security !== undefined) {
    await db
      .prepare(
        `INSERT INTO tools_stats (tool_id, downloads, security) VALUES (?, 0, ?)
         ON CONFLICT(tool_id) DO UPDATE SET security = excluded.security`
      )
      .bind(toolId, security as string | null)
      .run();
  }

  // spec.upstream works the same way: an object sets it, null clears it, and omitting the
  // field leaves it alone. The stored value is echoed either way.
  let upstreamText: string | null;
  if (upstream !== undefined) {
    const row = await db
      .prepare(
        `INSERT INTO tools_stats (tool_id, downloads, upstream) VALUES (?, 0, ?)
         ON CONFLICT(tool_id) DO UPDATE SET upstream = excluded.upstream
         RETURNING upstream`
      )
      .bind(toolId, upstream as string | null)
      .first<{ upstream: string | null }>();
    upstreamText = row?.upstream ?? null;
  } else {
    const row = await db.prepare('SELECT upstream FROM tools_stats WHERE tool_id = ?').bind(toolId).first<{ upstream: string | null }>();
    upstreamText = row?.upstream ?? null;
  }

  // spec.consolePlugin likewise: a name sets it, null clears it (the API then serves the tool
  // id), omitting it leaves it alone, and the stored value is echoed either way.
  let consolePluginText: string | null;
  if (consolePlugin !== undefined) {
    const row = await db
      .prepare(
        `INSERT INTO tools_stats (tool_id, downloads, console_plugin) VALUES (?, 0, ?)
         ON CONFLICT(tool_id) DO UPDATE SET console_plugin = excluded.console_plugin
         RETURNING console_plugin`
      )
      .bind(toolId, consolePlugin as string | null)
      .first<{ console_plugin: string | null }>();
    consolePluginText = row?.console_plugin ?? null;
  } else {
    const row = await db.prepare('SELECT console_plugin FROM tools_stats WHERE tool_id = ?').bind(toolId).first<{ console_plugin: string | null }>();
    consolePluginText = row?.console_plugin ?? null;
  }

  const hasMetadata = category || description || displayName || href || icon || git;
  if (hasMetadata) {
    await db
      .prepare(
        `INSERT INTO tools_stats (tool_id, downloads, category, description, display_name, href, icon, git)
         VALUES (?, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tool_id) DO UPDATE SET
           category = COALESCE(excluded.category, tools_stats.category),
           description = COALESCE(excluded.description, tools_stats.description),
           display_name = COALESCE(excluded.display_name, tools_stats.display_name),
           href = COALESCE(excluded.href, tools_stats.href),
           icon = COALESCE(excluded.icon, tools_stats.icon),
           git = COALESCE(excluded.git, tools_stats.git)`
      )
      .bind(toolId, category, description, displayName, href, icon, git)
      .run();
  }

  // deploySha256, upstream and consolePlugin are the values now stored, so seed.js can tell
  // they were kept (and that it isn't talking to an older worker, which drops the fields: 1.4
  // for the sha, 1.5 for upstream, 1.6 for consolePlugin). upstream is null when the tool has
  // none; consolePlugin is null when none is stored (the catalog then serves the tool id).
  return json({
    ok: true, toolId, version, openshift,
    deploySha256: stored?.deploy_sha256 ?? null,
    upstream: storedUpstream(upstreamText) ?? null,
    consolePlugin: consolePluginText,
  });
}

/* ------------------------------------------------------------------ */
/*  Router                                                            */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Health check
    if (pathname === '/health' && method === 'GET') {
      return json({ ok: true, version: '1.6.0' });
    }

    // GET stats (read-only, cached)
    if (pathname === '/v1/stats' && method === 'GET') {
      return handleGetStats(env.DB);
    }

    // GET catalog-format stats (for storefront sidecar public-catalog fetch)
    if ((pathname === '/v1/catalog' || pathname === '/') && method === 'GET') {
      return handleGetCatalog(env.DB);
    }

    // GET /v1/versions — all tool versions
    if (pathname === '/v1/versions' && method === 'GET') {
      return handleGetVersions(env.DB);
    }

    // GET /v1/versions/:toolId — versions for a single tool
    const versionMatch = pathname.match(/^\/v1\/versions\/([^/]+)$/);
    if (versionMatch && method === 'GET') {
      return handleGetVersionsByTool(env.DB, decodeURIComponent(versionMatch[1]));
    }

    // Write endpoints — rate limit
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

    // POST /v1/versions — admin-only upsert (failed auth attempts are throttled)
    if (pathname === '/v1/versions' && method === 'POST') {
      return handlePostVersion(request, env.DB, env, ip);
    }

    if (pathname === '/v1/stats/download' && method === 'POST') {
      if (await isRateLimited(ip, env)) {
        return errorResponse(429, 'Rate limited. Try again later.');
      }
      return handlePostDownload(request, env.DB);
    }

    if (pathname === '/v1/stats/rating' && method === 'POST') {
      if (await isRateLimited(ip, env)) {
        return errorResponse(429, 'Rate limited. Try again later.');
      }
      return handlePostRating(request, env.DB);
    }

    if (pathname === '/v1/stats/rating' && method === 'DELETE') {
      if (await isRateLimited(ip, env)) {
        return errorResponse(429, 'Rate limited. Try again later.');
      }
      return handleDeleteRating(request, env.DB);
    }

    return errorResponse(404, 'Not found');
  },
} satisfies ExportedHandler<Env>;
