ALTER TABLE personal_drive_connection
  ADD COLUMN recent_uploads jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(recent_uploads) = 'array');
