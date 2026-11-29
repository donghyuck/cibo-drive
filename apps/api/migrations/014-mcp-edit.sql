ALTER TABLE mcp_acs_tkn ADD COLUMN edit_aprv_yn boolean NOT NULL DEFAULT false;
ALTER TABLE doc_artcl ADD COLUMN cn_ver_no integer NOT NULL DEFAULT 0;
ALTER TABLE mcp_upld_req
  ADD COLUMN repl_artcl_idntfr uuid REFERENCES doc_artcl ON DELETE CASCADE,
  ADD COLUMN prev_ver_no integer;
CREATE TABLE objt_del_wait (
  s3_objt_key text PRIMARY KEY,
  del_after_dt timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
