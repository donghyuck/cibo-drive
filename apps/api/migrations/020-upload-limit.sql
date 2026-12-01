ALTER TABLE doc_space ADD COLUMN file_upld_lmt_mib integer NOT NULL DEFAULT 35
  CHECK (file_upld_lmt_mib BETWEEN 1 AND 64);
COMMENT ON COLUMN doc_space.file_upld_lmt_mib IS '공간의 파일당 업로드 제한 크기(MiB)';
ALTER TABLE mcp_upld_req DROP CONSTRAINT mcp_upld_req_file_sz_check,
  ADD CHECK (file_sz BETWEEN 0 AND 67108864);

CREATE INDEX doc_artcl_active_fingerprint ON doc_artcl(doc_space_idntfr,file_sha256,file_sz)
  WHERE del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL;
