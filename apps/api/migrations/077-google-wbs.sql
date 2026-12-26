-- Metadata review does not imply permission to disclose workbook contents.
ALTER TABLE google_svn_binding ADD COLUMN mcp_wbs_file text;
ALTER TABLE google_svn_binding ADD CONSTRAINT wbs_requires_review
  CHECK (mcp_wbs_file IS NULL OR mcp_review_label IS NOT NULL);
