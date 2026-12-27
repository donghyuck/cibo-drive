-- Granting folder metadata or WBS access must not disclose commit messages.
ALTER TABLE google_svn_binding ADD COLUMN mcp_history boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT history_requires_review CHECK (NOT mcp_history OR mcp_review_label IS NOT NULL);
