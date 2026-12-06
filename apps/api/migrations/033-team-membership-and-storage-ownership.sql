ALTER TABLE doc_space_acs_authrt
  ADD COLUMN team_role_cd text NOT NULL DEFAULT 'viewer'
    CHECK (team_role_cd IN ('admin', 'editor', 'viewer')),
  ADD COLUMN default_yn boolean NOT NULL DEFAULT true,
  DROP CONSTRAINT memberships_pkey,
  ADD PRIMARY KEY (acnt_idntfr, doc_space_idntfr);
UPDATE doc_space_acs_authrt m
  SET team_role_cd = a.role_cd
  FROM user_acnt a
  WHERE a.acnt_idntfr = m.acnt_idntfr;
CREATE UNIQUE INDEX doc_space_acs_authrt_default ON doc_space_acs_authrt(acnt_idntfr)
  WHERE default_yn;
CREATE INDEX doc_space_acs_authrt_space ON doc_space_acs_authrt(doc_space_idntfr, acnt_idntfr);

ALTER TABLE object_storage ADD COLUMN owner_space_idntfr integer REFERENCES doc_space;
-- Keep the existing root and object bindings. Unactivated connections were
-- registered for the original shared space.
UPDATE object_storage s SET owner_space_idntfr = coalesce((
  SELECT a.doc_space_idntfr FROM doc_artcl a
  WHERE a.storage_id = s.storage_id AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
  ORDER BY a.doc_space_idntfr LIMIT 1
), 1);
ALTER TABLE object_storage ALTER COLUMN owner_space_idntfr SET DEFAULT 1,
  ALTER COLUMN owner_space_idntfr SET NOT NULL;
CREATE INDEX object_storage_owner_space ON object_storage(owner_space_idntfr);

COMMENT ON COLUMN doc_space_acs_authrt.team_role_cd IS '해당 팀 문서 공간의 역할';
COMMENT ON COLUMN doc_space_acs_authrt.default_yn IS '기존 웹 세션과 MCP 연결이 사용하는 기본 팀 문서 공간';
COMMENT ON COLUMN object_storage.owner_space_idntfr IS '저장소 연결과 활성 루트의 소속 팀 문서 공간 식별자';
