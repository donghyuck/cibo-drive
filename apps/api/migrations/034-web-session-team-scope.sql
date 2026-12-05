ALTER TABLE lgn_ssn ADD COLUMN active_space_idntfr integer REFERENCES doc_space;
UPDATE lgn_ssn s SET active_space_idntfr=m.doc_space_idntfr
  FROM doc_space_acs_authrt m
  WHERE m.acnt_idntfr=s.acnt_idntfr AND m.default_yn;
COMMENT ON COLUMN lgn_ssn.active_space_idntfr IS '웹 세션에서 선택한 팀 문서 공간 식별자';
