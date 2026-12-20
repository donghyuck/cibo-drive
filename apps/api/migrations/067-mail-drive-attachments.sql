ALTER TABLE personal_mail_connection
  ADD COLUMN drive_attachment_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN drive_attachment_version uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD CONSTRAINT mail_drive_attachment_requires_send CHECK (NOT drive_attachment_enabled OR send_enabled);
