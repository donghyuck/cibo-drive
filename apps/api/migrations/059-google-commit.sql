-- Personal review receipts stay with the private binding, outside team backups.
ALTER TABLE google_svn_binding ADD COLUMN commit_log jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(commit_log)='array');
