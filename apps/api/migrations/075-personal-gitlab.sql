-- A NULL workspace identifies an account-owned GitLab project or read-only MCP token.
ALTER TABLE gitlab_project ALTER COLUMN space_id DROP NOT NULL;
CREATE UNIQUE INDEX gitlab_project_personal ON gitlab_project(connection_id,project_id) WHERE space_id IS NULL;
ALTER TABLE mcp_acs_tkn ALTER COLUMN doc_space_idntfr DROP NOT NULL;
ALTER TABLE mcp_acs_tkn ADD CONSTRAINT personal_mcp_read_only CHECK (
  doc_space_idntfr IS NOT NULL OR (NOT wrt_aprv_yn AND NOT edit_aprv_yn AND NOT trash_aprv_yn AND NOT original_read_yn
    AND oauth_clnt_id IS DISTINCT FROM 'cibo-knowledge')
);
