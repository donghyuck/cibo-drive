-- Existing personal tokens were approved for GitLab only. Never widen those grants.
ALTER TABLE mcp_acs_tkn ADD COLUMN personal_mail_yn boolean NOT NULL DEFAULT false;
ALTER TABLE mcp_acs_tkn ADD CONSTRAINT personal_mail_client CHECK (
  NOT personal_mail_yn OR (oauth_clnt_id IS NOT NULL AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex'))
);
