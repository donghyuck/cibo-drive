ALTER TABLE personal_drive_connection
  ADD COLUMN additional_roots jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(additional_roots) = 'array');
