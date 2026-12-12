ALTER TABLE svn_folder_policy ADD COLUMN sync_baseline jsonb NOT NULL DEFAULT '[]'::jsonb;
