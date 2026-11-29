ALTER TABLE doc_artcl ADD COLUMN rstr_src_ver_no integer CHECK (rstr_src_ver_no >= 0);
COMMENT ON COLUMN doc_artcl.rstr_src_ver_no IS '현 버전을 복원한 과거 버전 번호. 중복 복원 요청 식별에 사용';
