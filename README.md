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

Version rows are keyed by `(toolId, version, openshift)`: **one row per OpenShift minor**, `openshift` is a single string and `image` is that minor's combined tag. Optional fields: `channel`, `gitRef`, `deployUrl`, `deploySha256` (see below), `minStorefront` (semver), `versionSecurity` (the row's `versions[].security`; like `security`, an object sets it, `null` clears it, omitting it leaves it unchanged), tile metadata (`category`, `description`, `displayName`, `href`, `icon`, `git`), and `security` (the tool's `spec.security`; an object sets it, `null` clears it, omitting it leaves it unchanged). Declarations are capped at 16 KB. `/v1/catalog` returns `security` per tool and `minStorefront` / `security` per version; storefronts older than 1.6 ignore them.

**`deploySha256` (schema v7, worker 1.4)** is the sha256 of the bytes at the row's `deployUrl`, so a storefront can refuse a manifest that changed after the catalog was checked:
- a 64-character **lowercase** hex string sets it; `null` clears it; any other value (uppercase, empty string, wrong length, non-string) gets 400, and so does a sha without a `deployUrl`;
- omitting it keeps the stored value, **but only while `deployUrl` is unchanged**: a stored sha is the hash of the old URL's bytes, so posting a different URL (or none) without a sha clears it.

`/v1/catalog` and `/v1/versions` emit it as `deploySHA256` (the catalog's spelling), next to `deployUrl`. **Clients must take the two as a pair:** a sha is only ever emitted with its URL; a URL without a sha means the row isn't pinned. `/v1/versions` returns one entry per row, so each pair is that row's. `/v1/catalog` groups the minors of a version into one entry and, as for `image`, `gitRef` and `deployUrl`, takes the per-version fields from the first row of the group (the first `openshift` in string order, so `4.10` comes before `4.9`), so the URL and sha always come from the same row even if the minors' rows were seeded differently. **A version whose minors were seeded with different manifests publishes that first row's pair for all its minors:** the catalog has one bundle per version (D7), so give every minor's row the same `deployURL` and `deploySHA256`. Storefronts before 1.8 ignore `deploySHA256`.

The POST response echoes the stored value as `deploySha256`.

**Writes from storefronts are accepted only for known tools:** a `toolId` must be a DNS-1123 name with at least one published version row, otherwise downloads and ratings get 404. Seed a new tool's rows before announcing it, or its first downloads won't count (storefronts ignore the error).

## Publishing a release (seeding)

Run after the storefront PR that adds the rows is merged, against the storefront's `catalog/community.yaml`:

```bash
DRY_RUN=1 TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
ADMIN_TOKEN=<admin token> TOOL=<tool-id> CATALOG_PATH=../oct-storefront/catalog/community.yaml node seed.js
curl -s https://api.octools.net/v1/versions/<tool-id>
```

- `TOOL` limits the run to one tool; without it every catalog row is upserted (idempotent).
- Catalog rows listing several minors are posted as one row per minor; the catalog's `deployURL` is sent as `deployUrl` and its `deploySHA256` as `deploySha256` (`null` when the row has none, which clears a stale one). The dry run prints both. A row whose sha the API doesn't echo back counts as failed (exit 1): a worker older than 1.4 answers 200 but drops the field.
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
for f in schema.sql schema-v2.sql schema-v3.sql schema-v4.sql schema-v5.sql schema-v6.sql schema-v7.sql; do npx wrangler d1 execute octools-stats --local --file=$f; done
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

## Deploying

There is no CI; deploys are manual with a Cloudflare API token that has Workers and D1 permissions:

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
npx wrangler deploy --dry-run --outdir /tmp/w   # check bindings first
npx wrangler deploy
```

### Database migrations

Schema files are applied in order: `schema.sql`, `schema-v2.sql`, `schema-v3.sql`, `schema-v4.sql` (v4 adds the tile metadata columns `/v1/catalog` selects), `schema-v5.sql` (v5 adds the security and `min_storefront` columns that worker 1.2 selects), `schema-v6.sql` (v6 adds the `installs` table worker 1.3 uses to count each cluster once), `schema-v7.sql` (v7 adds `tool_versions.deploy_sha256`, which worker 1.4 selects). **Apply a migration before deploying code that needs it**, and record a restore point first:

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

## Related repositories

- `oct-storefront` — the in-console storefront and the canonical `catalog/community.yaml`
- `octools-website` — octools.net (API docs, developer guide)
