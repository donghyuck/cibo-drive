-- Personal bindings are excluded from team snapshots, just like the two accounts.
CREATE TABLE google_svn_binding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drive_id uuid NOT NULL REFERENCES personal_drive_connection(id) ON DELETE CASCADE,
  root_id text NOT NULL,
  folder_id text NOT NULL,
  ancestors text[] NOT NULL,
  svn_id uuid NOT NULL REFERENCES personal_svn_connection(id) ON DELETE CASCADE,
  directory text NOT NULL,
  baseline jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(baseline)='array'),
  checked_at timestamptz,
  UNIQUE(drive_id,folder_id)
);
CREATE INDEX google_svn_owner_root ON google_svn_binding(drive_id,root_id);
CREATE INDEX google_svn_source ON google_svn_binding(svn_id);
