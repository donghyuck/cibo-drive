ALTER TABLE personal_drive_connection
  ADD COLUMN recent_trash jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(recent_trash) = 'array');
