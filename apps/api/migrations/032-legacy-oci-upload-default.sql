-- A single-bucket API may still issue tickets during the migration or a rollback.
-- New writers explicitly save the selected storage ID with every ticket.
ALTER TABLE mcp_upld_req ALTER COLUMN storage_id SET DEFAULT 1;
