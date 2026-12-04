ALTER TABLE object_storage
  ADD COLUMN writes_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN write_generation integer NOT NULL DEFAULT 0;

ALTER TABLE mcp_upld_req
  ADD COLUMN storage_id integer REFERENCES object_storage,
  ADD COLUMN write_generation integer NOT NULL DEFAULT 0;
UPDATE mcp_upld_req AS upload
SET storage_id = COALESCE(
  (SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=upload.repl_artcl_idntfr),
  parent.storage_id
)
FROM doc_artcl AS parent WHERE parent.artcl_idntfr=upload.up_artcl_idntfr;
ALTER TABLE mcp_upld_req ALTER COLUMN storage_id SET NOT NULL;
