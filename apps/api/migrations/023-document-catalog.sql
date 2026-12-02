ALTER TABLE doc_artcl ADD COLUMN manual_doc_type text, ADD COLUMN project_nm text;
ALTER TABLE doc_artcl_txt ADD COLUMN catalog_rev_no integer, ADD COLUMN catalog_json jsonb;
CREATE INDEX doc_artcl_txt_catalog_pending ON doc_artcl_txt (artcl_idntfr)
  WHERE prcs_stts_cd='ready' AND catalog_rev_no IS NULL;
COMMENT ON COLUMN doc_artcl.manual_doc_type IS '관리자가 지정한 자료 유형. 파일 교체 시 유지';
COMMENT ON COLUMN doc_artcl.project_nm IS '관리자가 지정한 프로젝트 이름';
COMMENT ON COLUMN doc_artcl_txt.catalog_rev_no IS '요약을 생성한 파일 버전 번호';

CREATE FUNCTION invalidate_document_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.catalog_rev_no := NULL;
  NEW.catalog_json := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_document_catalog_before_text
BEFORE UPDATE OF src_sctn_list,prcs_stts_cd ON doc_artcl_txt
FOR EACH ROW WHEN (OLD.src_sctn_list IS DISTINCT FROM NEW.src_sctn_list OR OLD.prcs_stts_cd IS DISTINCT FROM NEW.prcs_stts_cd)
EXECUTE FUNCTION invalidate_document_catalog();
