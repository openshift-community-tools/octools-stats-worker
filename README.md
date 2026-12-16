# octools-stats-worker

Cloudflare Worker behind **https://api.octools.net**: the public catalog API for OpenShift Community Tools (OCT). It serves version rows, download counts and ratings, backed by a D1 database. The public API reference is https://octools.net/api/.

**Community project. Not officially supported by Red Hat.**

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | `{"ok":true,"version":...}` |
| GET | `/v1/catalog` | none | All tools with stats, metadata and version rows; installed storefronts sync from this (hourly) |
| GET | `/v1/stats` | none | Downloads and ratings |
| GET | `/v1/versions`, `/v1/versions/:toolId` | none | Version rows |
| POST | `/v1/versions` | **admin** | Upsert one version row |
| POST | `/v1/stats/download` | none, rate-limited | Count an install (storefront Add; known tools only). With `clusterHash` (storefront 1.6.1+) each cluster counts once per tool; without it every call counts |
| POST / DELETE | `/v1/stats/rating` | none, rate-limited | Upsert / remove a rating (deduped by cluster hash; known tools only) |

Version rows are keyed by `(toolId, version, openshift)`: **one row per OpenShift minor**, `openshift` is a single string and `image` is that minor's combined tag (a packaged upstream project's rows name the upstream plugin image pinned, `registry/repo:tag@sha256:<digest>`). Optional fields: `channel`, `gitRef`, `deployUrl`, `deploySha256` (see below), `minStorefront` (semver), `versionSecurity` (the row's `versions[].security`; like `security`, an object sets it, `null` clears it, omitting it leaves it unchanged), tile metadata (`category`, `description`, `displayName`, `href`, `icon`, `git`), `security` (the tool's `spec.security`; an object sets it, `null` clears it, omitting it leaves it unchanged), `upstream` (the tool's `spec.upstream`, see below) and `consolePlugin` (the tool's `spec.consolePlugin`, see below). Declarations are capped at 16 KB. `/v1/catalog` returns `consolePlugin`, `security` and `upstream` per tool and `minStorefront` / `security` per version; storefronts older than 1.6 ignore `security` and `minStorefront`, older than 1.9 `upstream`.

**`deploySha256` (schema v7, worker 1.4)** is the sha256 of the bytes at the row's `deployUrl`, so a storefront can refuse a manifest that changed after the catalog was checked:
- a 64-character **lowercase** hex string sets it; `null` clears it; any other value (uppercase, empty string, wrong length, non-string) gets 400, and so does a sha without a `deployUrl`;
- omitting it keeps the stored value, **but only while `deployUrl` is unchanged**: a stored sha is the hash of the old URL's bytes, so posting a different URL (or none) without a sha clears it.

`/v1/catalog` and `/v1/versions` emit it as `deploySHA256` (the catalog's spelling), next to `deployUrl`. **Clients must take the two as a pair:** a sha is only ever emitted with its URL; a URL without a sha means the row isn't pinned. `/v1/versions` returns one entry per row, so each pair is that row's. `/v1/catalog` groups the minors of a version into one entry and, as for `image`, `gitRef` and `deployUrl`, takes the per-version fields from the first row of the group (the first `openshift` in string order, so `4.10` comes before `4.9`), so the URL and sha always come from the same row even if the minors' rows were seeded differently. **A version whose minors were seeded with different manifests publishes that first row's pair for all its minors:** the catalog has one bundle per version (D7), so give every minor's row the same `deployURL` and `deploySHA256`. Storefronts before 1.8 ignore `deploySHA256`.

The POST response echoes the stored value as `deploySha256`.

**`upstream` (schema v8, worker 1.5)** is the tool's `spec.upstream`: a packaged upstream project's repository, author and bug tracker, which storefront 1.9 shows on catalog tiles as "by <author> · Report an issue". It is stored per tool (`tools_stats.upstream`) and checked with the storefront's rules (`parseUpstream` in `src/utils/parse-tools.ts` and step 7b of `scripts/validate-catalog.sh`; keep the three in step):
- an object with exactly `git`, `author` and `issues`, no other keys;
- `git` and `issues`: https URLs with a host and no credentials (no `user@` or `user:password@`), without surrounding whitespace. `http:`, `javascript:` and anything else get 400;
- `author`: a string of 1 to 100 code points once trimmed (a character outside the BMP counts once), with no control or invisible format characters anywhere in it: C0 and C1 controls, DEL, the soft hyphen, Arabic and Syriac format marks, the Mongolian vowel separator, zero-width characters, bidi embeddings, overrides and isolates, word joiners, the BOM, interlinear annotation characters and tag characters (`HIDDEN_CHARS`, a copy of the storefront's). It is stored trimmed.

An object sets it, `null` clears it, and omitting the field leaves it unchanged, as for `security`; `seed.js` always sends it. An invalid value gets 400 before anything is written, so the row isn't stored either. The POST response echoes the stored value as `upstream` (`null` when the tool has none), whether or not the request sent one. `/v1/catalog` emits `upstream` only for tools that have one, and checks the stored value again, so a value written to D1 by hand that the storefront would drop is never served. Storefronts treat it as display-only: they show it only for catalog tools, and `yarn check-api` in the storefront compares it with the catalog.

**`consolePlugin` (schema v9, worker 1.6)** is the tool's `spec.consolePlugin`: the name storefronts give the tool's ConsolePlugin (and, for a plugin-only tool, its Namespace and Deployment) and enable in the console. The console loads a plugin only under the name its own manifest has, so a wrong name leaves the tool installed but refused ("Plugin ... is not allowed to be loaded"). Storefronts take it from `/v1/catalog` for public-only tools, and in place of their bundled value for the others. It is stored per tool (`tools_stats.console_plugin`):
- a lowercase RFC 1123 label: 1 to 63 characters, `[a-z0-9]([-a-z0-9]*[a-z0-9])?`, taken as sent (not trimmed). Capitals, `_`, `.`, spaces (also leading or trailing), a newline, non-ASCII characters, a leading or trailing `-`, 64 characters or more, `""` and non-strings get 400 before anything is written, so the row isn't stored either;
- a name sets it, `null` clears it, and omitting the field leaves it unchanged, as for `upstream`; `seed.js` always sends it;
- the POST response echoes the stored value as `consolePlugin` (`null` when none is stored), whether or not the request sent one.

`/v1/catalog` emits the stored name, checked again (a value written to D1 by hand that isn't a valid name is never served), and **the tool id when none is stored**. Every worker before 1.6 served the id, so tools whose plugin is named after the tool (all of them before `oct-resource-relationships`) are unchanged without a re-seed. `yarn check-api` in the storefront compares it with the catalog (`metadata.name` when the catalog sets none).

**Writes from storefronts are accepted only for known tools:** a `toolId` must be a DNS-1123 name with at least one published version row, otherwise downloads and ratings get 404. Seed a new tool's rows before announcing it, or its first downloads won't count (storefronts ignore the error).

## Adding a catalog field

Storefronts install from `/v1/catalog`, not from the storefront repository, and this API serves only what it stores: a catalog field it doesn't carry is dropped, or replaced by a default, without an error anywhere. Until 1.6 every tool's `consolePlugin` was its id, which went unnoticed until the first tool whose plugin has another name; storefronts then created a ConsolePlugin the console refused. So when the catalog gains a field the storefront reads, or a tool is the first to use one differently, change these together:

1. A schema file `schema-v<N>.sql` (additive: the previous worker must still run on it, so a rollback needs no migration).
2. `POST /v1/versions`: validate the field and answer 400 before any write; a value sets it, `null` clears it, omitting it keeps it; echo the stored value in the response.
3. `/v1/catalog`: serve it, checked again on read, with the old behaviour as the fallback when nothing is stored.
4. `seed.js`: send it with every row and fail the row when the API doesn't echo it back (an older worker).
5. oct-storefront `scripts/check-api.ts`: compare the API with the catalog, as a note below the new worker version and a failure from it.

Apply the schema, deploy the worker, and only then seed the tools that use the field. Afterwards install one of them from a storefront on a test cluster before anyone is told it is live.

## Publishing a release (seeding)

Run after the storefront PR that adds the rows is merged, against the storefront's `catalog/community.yaml`:

```bash
DRY_RUN=1 TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
ADMIN_TOKEN=<admin token> TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
curl -s https://api.octools.net/v1/versions/<tool-id>
```

- `TOOL` limits the run to one tool; without it every catalog row is upserted (idempotent).
- Catalog rows listing several minors are posted as one row per minor; the catalog's `deployURL` is sent as `deployUrl` and its `deploySHA256` as `deploySha256` (`null` when the row has none, which clears a stale one). The tool's `spec.upstream` is sent with every row as `upstream`, as the catalog has it (`null` when it has none, which clears a stale one), and its `spec.consolePlugin` as `consolePlugin` (likewise; `null` makes the API serve the id). The dry run prints all four. A row whose sha or upstream the API doesn't echo back counts as failed (exit 1): a worker older than 1.4 answers 200 but drops the sha, and one older than 1.5 drops the upstream (a tool without an upstream has nothing to lose and passes). `consolePlugin` likewise: a 1.6 worker always echoes it and it must be what was sent; a worker older than 1.6 leaves it out and serves the id, so there the row passes only when the catalog's name is the tool id (or unset), and fails otherwise ("is the worker older than 1.6?"). A row the API refuses, for example an upstream with an `http:` URL or a `consolePlugin` with capitals, fails with the API's message, and nothing is written for it.
- Rows with an inline `deployYAML` are refused (exit 2, nothing written): the API can't carry it.
- Use `curl` to check results: Cloudflare rejects some default client user agents (Python `urllib` gets 403).

## The admin token

`ADMIN_TOKEN` is a **Worker secret**, never a `[vars]` entry and never committed (`seed.js` refuses to write without it). Maintainers keep it in a password manager. To rotate:

```bash
openssl rand -hex 32 > <private file, mode 600>
npx wrangler secret put ADMIN_TOKEN < <that file>
```

An old value that was ever committed must be treated as public and rotated, not just moved.

The worker compares the token in constant time and **fails closed** if `ADMIN_TOKEN` is unset or empty. Repeated failed admin attempts from one IP are throttled (10 per minute, then HTTP 429); successful requests, such as a full `seed.js` run, are not limited.

## Rate limits

Writes (`/v1/stats/download`, `/v1/stats/rating`) are limited to 20 per minute per client IP, counted per Cloudflare location (see below).

- With the `WRITE_LIMITER` binding in `wrangler.toml` (Workers Rate Limiting), the limit is shared by all isolates in a Cloudflare location. It is counted per location, not globally.
- Without it, the worker falls back to a per-isolate in-memory limiter. That is weaker, because each isolate counts separately.
- **Admin endpoints:** after 10 failed token attempts in a minute an IP gets 429 from that isolate, even with the right token, until the minute is over. Successful requests don't count, so seeding isn't slowed. This counter is per isolate; for a real limit add a Cloudflare WAF rate-limiting rule for `POST /v1/versions`.

Known limits: ratings accept any well-formed cluster hash, so someone rotating IPs can still add rows (at most 20 writes per minute per IP); downloads and ratings are only accepted for tools with published versions.

## Testing locally

Nothing here touches production:

```bash
npm ci
# In order: a plain glob sorts schema-v2.sql before schema.sql.
for f in schema.sql schema-v2.sql schema-v3.sql schema-v4.sql schema-v5.sql schema-v6.sql schema-v7.sql schema-v8.sql schema-v9.sql; do npx wrangler d1 execute octools-stats --local --file=$f; done
npx wrangler dev --local --var ADMIN_TOKEN:local-test-token
curl -s localhost:8787/health
```

There is no test harness. Changes to `POST /v1/versions` and the version fields were checked by hand against this local server: admin POSTs with `curl -X POST localhost:8787/v1/versions -H 'Authorization: Bearer local-test-token' -H 'Content-Type: application/json' -d '<row JSON>'`, then `GET /v1/versions/<tool>` and `GET /v1/catalog`. Re-run this matrix after changing them:

| Case | Expected |
| --- | --- |
| `deploySha256` lowercase 64-hex with a `deployUrl` | 200, the response echoes it; both GETs emit `deploySHA256` next to `deployUrl` |
| Same row again, `deploySha256` omitted, same `deployUrl` | sha kept |
| `deploySha256` omitted, different `deployUrl` (or none) | sha cleared |
| `deploySha256: null` | sha cleared |
| `deploySha256` uppercase, `""`, 63 or 65 hex, a number, an object, padded with spaces | 400, stored row unchanged |
| `deploySha256` without `deployUrl` | 400 |
| Any string field (`toolId`, `deployUrl`, `image`, ...) as a number or an object; a body that is not a JSON object | 400 (not 500); same for `/v1/stats/download` and `/v1/stats/rating` |
| Two minors of one version with different URL/sha pairs | `/v1/versions`: each row's own pair; `/v1/catalog`: one entry with the first row's URL and sha together |
| Row with a URL and no sha | only `deployUrl` emitted |
| Row with a sha and no URL (inserted by hand in D1) | neither emitted |
| `OCTOOLS_API=http://localhost:8787 ADMIN_TOKEN=local-test-token TOOL=oct-storage-bench node seed.js` | all rows succeed; `/v1/catalog` shows `deploySHA256` on the rows whose catalog entry has one |
| The same seed against a worker that drops the field (e.g. 1.3) | rows with a sha fail, exit 1 |
| `DRY_RUN=1` with a catalog row carrying an inline `deployYAML` | refused, exit 2 |
| `upstream` `{"git":"https://...","author":"Jane Example","issues":"https://.../issues"}` | 200, the response echoes it; `/v1/catalog` emits it on the tool |
| Same tool again, `upstream` omitted | kept, and echoed |
| `upstream` with `"author":"  Jane Example "` | 200, stored and echoed trimmed |
| `upstream` with an author of 100 characters outside the BMP (e.g. emoji), or non-ASCII letters | 200 |
| `upstream.git` or `issues` `http://...`, `javascript:alert(1)`, `https://user:pw@host/...`, `https://token@host/...`, `" https://..."` (leading space), `github.com/x` | 400, nothing written (a row with a new version isn't stored either, the stored upstream is unchanged) |
| `upstream.author` with U+202E or U+2066 (bidi), U+200B (zero-width space), a leading U+FEFF (BOM), U+E0041 (tag character) or a newline | 400, nothing written |
| `upstream.author` of 101 characters (ASCII, or outside the BMP); `""`; only spaces; missing; a number | 400, nothing written |
| `upstream` with another key (`homepage`), without `issues`, `{}`, an array, a string, `false` | 400, nothing written |
| `upstream: null` | cleared: echoed as `null`, `/v1/catalog` emits no `upstream`; a later row without the field echoes `null` |
| `DRY_RUN=1 TOOL=<tool>` on a catalog whose tool has `spec.upstream` | every row prints `upstream` as the catalog has it (`null` for other tools) |
| `seed.js` (no `TOOL`) against this worker, with one tool given a `spec.upstream` whose author has surrounding spaces | all rows succeed; `/v1/catalog` shows that tool's upstream, author trimmed, and no other tool's |
| Re-seed that tool from a catalog without `spec.upstream` | cleared |
| Seed a tool whose `spec.upstream.issues` is `http://...` | every row fails with the API's 400 message, exit 1; the stored upstream is unchanged |
| The new `seed.js` against a 1.4 worker | tools without `spec.upstream` succeed; a tool with one fails every row ("is the worker older than 1.5?"), exit 1 |
| The storefront's `apiProblems` (`scripts/check-api.ts`) on the local `/v1/catalog` after a full seed | no problems: the storefront parses the served upstream as the catalog's |
| `consolePlugin` `"resource-relationships"`; also `"a"`, 63 characters, `"0-9"` | 200, the response echoes it; `/v1/catalog` emits it as the tool's `consolePlugin` |
| Same tool again, `consolePlugin` omitted | kept, and echoed |
| `consolePlugin` with capitals (`Resource-Relationships`), `_`, `.`, `/`, `:`, a space inside, a leading or trailing space or newline, a YAML-looking `"x\nnamespace: kube-system"`, non-ASCII (`résumé`, a fullwidth digit, U+200B), a leading or trailing `-`, `"-"`, 64 characters, `""`, a number, `0`, an object, an array, `true`, `false` | 400, nothing written (a row with a new version isn't stored, a valid `upstream` in the same request isn't either, the stored name is unchanged; for a tool not seen before, no `tools_stats` or `tool_versions` row) |
| `consolePlugin: null` | cleared: echoed as `null`, `/v1/catalog` emits the tool id; a later row without the field echoes `null` |
| A tool never given one, or with version rows only (no `tools_stats` row) | `/v1/catalog` emits the tool id; the POST echoes `null` |
| A `console_plugin` written to D1 by hand that isn't a valid name (capitals, a space, `''`, a newline, 64 characters) | `/v1/catalog` emits the tool id |
| `consolePlugin` invalid, no admin token | 401 (auth first) |
| `DRY_RUN=1 TOOL=oct-resource-relationships` on the storefront catalog | every row prints `"consolePlugin":"resource-relationships"` (the id for tools named after their plugin) |
| `seed.js` (no `TOOL`) against this worker | all rows succeed; `/v1/catalog` serves every tool's `spec.consolePlugin` (`resource-relationships` for `oct-resource-relationships`, the id for the others) |
| The previous `seed.js` (no `consolePlugin`) for any tool against this worker | all rows succeed; the stored name is kept |
| Re-seed a tool from a catalog without `spec.consolePlugin`, then from one with an invalid name | the first clears it (`/v1/catalog` emits the id); the second fails every row with the API's 400 message, exit 1, nothing changed |
| The new `seed.js` against a 1.5 worker | tools whose `spec.consolePlugin` is their id (or unset) succeed; `oct-resource-relationships` fails every row ("is the worker older than 1.6?"), exit 1 |
| The storefront's `apiProblems` on the local `/v1/catalog` after a full seed, with `apiVersion` `1.6.0` | no problems (on a 1.5 worker's catalog: a note for `oct-resource-relationships` as 1.5.0, a problem as 1.6.0) |

## Deploying

There is no CI; deploys are manual with a Cloudflare API token that has Workers and D1 permissions:

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
npx wrangler deploy --dry-run --outdir /tmp/w   # check bindings first
npx wrangler deploy
```

### Database migrations

Schema files are applied in order: `schema.sql`, `schema-v2.sql`, `schema-v3.sql`, `schema-v4.sql` (v4 adds the tile metadata columns `/v1/catalog` selects), `schema-v5.sql` (v5 adds the security and `min_storefront` columns that worker 1.2 selects), `schema-v6.sql` (v6 adds the `installs` table worker 1.3 uses to count each cluster once), `schema-v7.sql` (v7 adds `tool_versions.deploy_sha256`, which worker 1.4 selects), `schema-v8.sql` (v8 adds `tools_stats.upstream`, which worker 1.5 selects), `schema-v9.sql` (v9 adds `tools_stats.console_plugin`, which worker 1.6 selects). **Apply a migration before deploying code that needs it**, and record a restore point first:

```bash
npx wrangler d1 time-travel info octools-stats            # note the bookmark
npx wrangler d1 execute octools-stats --remote --file=./schema-vN.sql
npx wrangler d1 execute octools-stats --remote --command "SELECT name FROM pragma_table_info('tools_stats')"
# rollback if needed: npx wrangler d1 time-travel restore octools-stats --bookmark=<bookmark>
```

After a deploy, re-run `seed.js` without `TOOL` if new columns need to be filled for every tool.

#### Releasing v7 (worker 1.4, `deploySHA256`)

Worker 1.4 selects `deploy_sha256`, so `/v1/catalog` and `/v1/versions` fail until v7 is applied (installed storefronts sync from `/v1/catalog`). Apply v7 first:

```bash
# 1. Restore point
npx wrangler d1 time-travel info octools-stats            # note the bookmark
# 2. Apply v7
npx wrangler d1 execute octools-stats --remote --file schema-v7.sql
# 3. Verify the column (deploy_sha256 must be listed)
npx wrangler d1 execute octools-stats --remote --command "SELECT name FROM pragma_table_info('tool_versions')"
# 4. Deploy
npx wrangler deploy --dry-run --outdir /tmp/w
npx wrangler deploy
curl -s https://api.octools.net/health                    # "version":"1.4.0"
# 5. Re-seed the tools whose rows carry a sha
DRY_RUN=1 TOOL=oct-storage-bench CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
ADMIN_TOKEN=<admin token> TOOL=oct-storage-bench CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
curl -s https://api.octools.net/v1/catalog                # deploySHA256 on oct-storage-bench 0.2.1
# rollback if needed: npx wrangler d1 time-travel restore octools-stats --bookmark=<bookmark>
```

v7 only adds a nullable column, so the 1.3 worker keeps working on it: if step 4 goes wrong, redeploy 1.3 without restoring the database. **Before rolling forward to 1.4 again:** 1.3 updates `deploy_url` but never touches `deploy_sha256`, so a seed run while 1.3 was live can leave a sha next to a URL it wasn't computed for, and 1.4 would emit that mismatched pair. If anything was seeded while 1.3 was live, run `npx wrangler d1 execute octools-stats --remote --command "UPDATE tool_versions SET deploy_sha256 = NULL"` before deploying 1.4, then re-seed every tool (no `TOOL`) with the new seed.js.

#### Releasing v8 (worker 1.5, `upstream`)

Worker 1.5 selects `tools_stats.upstream`, so `/v1/catalog` and `POST /v1/versions` fail until v8 is applied (installed storefronts sync from `/v1/catalog`). Apply v8 first:

```bash
# 1. Restore point
npx wrangler d1 time-travel info octools-stats            # note the bookmark
# 2. Apply v8
npx wrangler d1 execute octools-stats --remote --file schema-v8.sql
# 3. Verify the column (upstream must be listed)
npx wrangler d1 execute octools-stats --remote --command "SELECT name FROM pragma_table_info('tools_stats')"
# 4. Deploy
npx wrangler deploy --dry-run --outdir /tmp/w
npx wrangler deploy
curl -s https://api.octools.net/health                    # "version":"1.5.0"
# 5. Re-seed the tools whose catalog entry has spec.upstream (none before the first
#    packaged upstream project); any seed from now on sends it
DRY_RUN=1 TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
ADMIN_TOKEN=<admin token> TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
curl -s https://api.octools.net/v1/catalog                # upstream on that tool
# rollback if needed: npx wrangler d1 time-travel restore octools-stats --bookmark=<bookmark>
```

v8 only adds a nullable column, so the 1.4 worker keeps working on it: if step 4 goes wrong, redeploy 1.4 without restoring the database. **Before rolling forward to 1.5 again:** 1.4 never touches `upstream`, so a tool whose `spec.upstream` was removed or changed while 1.4 was live keeps its old value. If anything was seeded while 1.4 was live, re-seed every tool (no `TOOL`) once 1.5 is back.

#### Releasing v9 (worker 1.6, `consolePlugin`)

Worker 1.6 selects `tools_stats.console_plugin`, so `/v1/catalog` and `POST /v1/versions` fail until v9 is applied (installed storefronts sync from `/v1/catalog`). Apply v9 first:

```bash
# 1. Restore point
npx wrangler d1 time-travel info octools-stats            # note the bookmark
# 2. Apply v9
npx wrangler d1 execute octools-stats --remote --file schema-v9.sql
# 3. Verify the column (console_plugin must be listed)
npx wrangler d1 execute octools-stats --remote --command "SELECT name FROM pragma_table_info('tools_stats')"
# 4. Deploy
npx wrangler deploy --dry-run --outdir /tmp/w
npx wrangler deploy
curl -s https://api.octools.net/health                    # "version":"1.6.0"
curl -s https://api.octools.net/v1/catalog                # every tool still listed, consolePlugin = id
# 5. Re-seed the tools whose spec.consolePlugin differs from metadata.name (the first:
#    oct-resource-relationships, plugin resource-relationships); the others are served
#    their id, which is their name, and any later seed sends the field
DRY_RUN=1 TOOL=oct-resource-relationships CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
ADMIN_TOKEN=<admin token> TOOL=oct-resource-relationships CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
curl -s https://api.octools.net/v1/catalog                # consolePlugin: resource-relationships on that tool
# rollback if needed: npx wrangler d1 time-travel restore octools-stats --bookmark=<bookmark>
```

v9 only adds a nullable column, so the 1.5 worker keeps working on it: if step 4 goes wrong, redeploy 1.5 without restoring the database (it serves every tool's id again, which breaks the plugin of `oct-resource-relationships` as before). **Before rolling forward to 1.6 again:** 1.5 never touches `console_plugin`, so a tool whose `spec.consolePlugin` changed while 1.5 was live keeps its old name. If anything was seeded while 1.5 was live, re-seed every tool (no `TOOL`) once 1.6 is back.

## Related repositories

- `oct-storefront` — the in-console storefront and the canonical `catalog/community.yaml`
- `octools-website` — octools.net (API docs, developer guide)
