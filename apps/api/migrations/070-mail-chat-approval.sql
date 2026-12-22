ALTER TABLE personal_mail_connection
  ADD COLUMN chat_send_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT mail_chat_send_requires_send CHECK (NOT chat_send_enabled OR send_enabled);
