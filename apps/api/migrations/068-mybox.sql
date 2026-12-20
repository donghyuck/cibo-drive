ALTER TABLE personal_drive_connection DROP CONSTRAINT personal_drive_connection_provider_check;
ALTER TABLE personal_drive_connection ADD CONSTRAINT personal_drive_connection_provider_check
  CHECK (provider IN ('onedrive','google','mybox')),
  ADD COLUMN mybox_grants jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(mybox_grants)='array'),
  ADD COLUMN mybox_revision integer NOT NULL DEFAULT 1;
