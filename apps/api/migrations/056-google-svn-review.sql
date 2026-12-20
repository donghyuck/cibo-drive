-- The folder label is captured at opt-in. NULL denies all MCP access.
ALTER TABLE google_svn_binding ADD COLUMN mcp_review_label text;
