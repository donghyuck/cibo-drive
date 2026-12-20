ALTER TABLE personal_mail_connection ADD COLUMN attachment_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT mail_attachment_requires_access CHECK (NOT attachment_enabled OR mcp_enabled);
