-- Optional original fingerprint opts an authorized editor into three-way rework.
ALTER TABLE mcp_upld_req
  ADD COLUMN base_sha256 text CHECK (base_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN fallback_name text,
  ADD COLUMN saved_result jsonb;
