ALTER TABLE personal_mail_connection
  ADD COLUMN chat_send_token_id uuid REFERENCES mcp_acs_tkn(tkn_idntfr) ON DELETE SET NULL,
  ADD CONSTRAINT mail_chat_send_requires_send CHECK (chat_send_token_id IS NULL OR send_enabled);
