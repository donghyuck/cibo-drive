ALTER TABLE personal_mail_connection
  ADD COLUMN send_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN send_version uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD CONSTRAINT mail_send_requires_access CHECK (NOT send_enabled OR mcp_enabled);
