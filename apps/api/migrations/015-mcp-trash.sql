ALTER TABLE mcp_acs_tkn ADD COLUMN trash_aprv_yn boolean NOT NULL DEFAULT false;
CREATE TABLE mcp_trash_cfm (
  tkn_idntfr uuid PRIMARY KEY REFERENCES mcp_acs_tkn ON DELETE CASCADE,
  cfm_idntfr uuid NOT NULL,
  artcl_idntfr uuid NOT NULL REFERENCES doc_artcl ON DELETE CASCADE,
  job_type_cd text NOT NULL CHECK (job_type_cd IN ('trash','restore')),
  restore_nm text,
  snapshot_hash text NOT NULL,
  expry_dt timestamptz NOT NULL
);
