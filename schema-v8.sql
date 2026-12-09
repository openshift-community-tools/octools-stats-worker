-- v8: packaged upstream projects in the public catalog.
--   tools_stats.upstream  spec.upstream as JSON: {"git","author","issues"} (NULL = not a
--                         packaged upstream project). The worker validates it on POST with the
--                         storefront's rules (https URLs without credentials, an author of
--                         1-100 code points without control or invisible format characters).
-- /v1/catalog emits it per tool as upstream; storefronts before 1.9 ignore it.
-- Existing rows get NULL; re-seed the tools whose catalog entry has spec.upstream.
-- Apply before deploying the v1.5 worker (it selects the column).
ALTER TABLE tools_stats ADD COLUMN upstream TEXT;
