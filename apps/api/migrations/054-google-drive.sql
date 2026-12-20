ALTER TABLE personal_drive_connection DROP CONSTRAINT personal_drive_connection_provider_check;
ALTER TABLE personal_drive_connection ADD CONSTRAINT personal_drive_connection_provider_check
  CHECK (provider IN ('onedrive', 'google'));
ALTER TABLE personal_drive_oauth ADD COLUMN provider text NOT NULL DEFAULT 'onedrive'
  CHECK (provider IN ('onedrive', 'google'));
