-- Personal sync metadata stays out of team backups with the existing tables.
ALTER TABLE google_svn_binding ADD COLUMN sync_state jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE personal_drive_oauth ADD COLUMN upgrade_drive uuid;
