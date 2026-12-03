-- v7: pin a version's deploy manifest by sha256.
--   tool_versions.deploy_sha256  versions[].deploySHA256: sha256 of the bytes at deploy_url
--                                (64 lowercase hex; NULL = not pinned)
-- /v1/catalog and /v1/versions emit it as deploySHA256, only next to its deployUrl.
-- Existing rows get NULL; re-seed the tools whose catalog rows carry a sha.
-- Apply before deploying the v1.4 worker (it selects the column).
ALTER TABLE tool_versions ADD COLUMN deploy_sha256 TEXT;
