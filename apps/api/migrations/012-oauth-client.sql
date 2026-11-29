ALTER TABLE mcp_acs_tkn ADD COLUMN oauth_clnt_id text;
UPDATE mcp_acs_tkn SET oauth_clnt_id = 'cibo-codex' WHERE oauth_rsrc_url IS NOT NULL;
