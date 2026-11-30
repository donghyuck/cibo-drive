ALTER TABLE doc_space_acs_authrt ADD COLUMN trash_purge_yn boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN doc_space_acs_authrt.trash_purge_yn IS '해당 문서 공간의 휴지통 비우기 권한 부여 여부';
