ALTER TABLE mcp_acs_tkn ADD COLUMN wrt_aprv_yn boolean NOT NULL DEFAULT false;
ALTER TABLE doc_artcl ADD COLUMN file_sha256 text;
CREATE TABLE mcp_upld_req (
  req_sha256 text PRIMARY KEY,
  tkn_idntfr uuid NOT NULL REFERENCES mcp_acs_tkn ON DELETE CASCADE,
  up_artcl_idntfr uuid NOT NULL REFERENCES doc_artcl ON DELETE CASCADE,
  artcl_nm text NOT NULL,
  file_sz integer NOT NULL CHECK (file_sz BETWEEN 0 AND 31457280),
  file_sha256 text NOT NULL,
  expry_dt timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
CREATE INDEX mcp_upld_req_expiry ON mcp_upld_req(expry_dt);
