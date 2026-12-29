-- NULL preserves pre-2.1 grants and manual tokens. Empty arrays grant no external services.
ALTER TABLE mcp_acs_tkn ADD COLUMN service_scopes text[];
