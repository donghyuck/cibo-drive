ALTER TABLE mcp_acs_tkn ADD COLUMN frst_inq_dt timestamptz;
COMMENT ON COLUMN mcp_acs_tkn.frst_inq_dt IS 'ChatGPT 연결의 첫 문서 조회 성공 일시';
