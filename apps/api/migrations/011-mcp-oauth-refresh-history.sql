CREATE TABLE mcp_rfrsh_tkn_hstry (
  rfrsh_tkn_sha256 text PRIMARY KEY,
  tkn_idntfr uuid NOT NULL REFERENCES mcp_acs_tkn ON DELETE CASCADE
);
CREATE INDEX mcp_rfrsh_tkn_hstry_connection ON mcp_rfrsh_tkn_hstry(tkn_idntfr);

COMMENT ON TABLE mcp_rfrsh_tkn_hstry IS '연결별 사용 완료 OAuth 갱신 토큰 해시. 재사용 감지에 사용';
COMMENT ON COLUMN mcp_rfrsh_tkn_hstry.rfrsh_tkn_sha256 IS '이미 교체된 갱신 토큰의 SHA-256 해시';
COMMENT ON COLUMN mcp_rfrsh_tkn_hstry.tkn_idntfr IS '갱신 토큰이 속했던 MCP 연결 식별자';
