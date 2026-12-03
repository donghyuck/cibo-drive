CREATE TABLE doc_type_def (
  doc_type_cd text PRIMARY KEY,
  doc_type_nm text NOT NULL,
  doc_type_expln text NOT NULL,
  clsfc_term_list text[] NOT NULL DEFAULT '{}',
  use_yn boolean NOT NULL DEFAULT true,
  CHECK (doc_type_cd ~ '^[a-z][a-z0-9_]{0,63}$'),
  CHECK (char_length(doc_type_nm) BETWEEN 1 AND 80),
  CHECK (char_length(doc_type_expln) BETWEEN 1 AND 500),
  CHECK (cardinality(clsfc_term_list) <= 30),
  CHECK (doc_type_cd <> 'unclassified' OR use_yn)
);
CREATE UNIQUE INDEX doc_type_def_nm_uniq ON doc_type_def (lower(normalize(doc_type_nm, NFC)));

INSERT INTO doc_type_def(doc_type_cd,doc_type_nm,doc_type_expln,clsfc_term_list) VALUES
 ('book','도서','출판된 책 또는 전자책',ARRAY['전자책','출판사','ebook','epub']),
 ('proposal','제안서','사업이나 프로젝트의 접근 방법과 실행 계획을 제안하는 문서',ARRAY['제안서','사업 제안','제안 요청','proposal','rfp']),
 ('development','개발 산출물','개발 업무에서 작성한 가이드와 계획 등 산출물',ARRAY['개발 산출물','개발 가이드','개발 계획','developer guide']),
 ('design','설계서','시스템 구조와 구성 요소 또는 인터페이스를 설계한 문서',ARRAY['설계서','아키텍처 명세','시스템 설계','design document']),
 ('specification','명세서','요구사항과 인터페이스의 동작을 정의하는 문서',ARRAY['요구사항 명세','요구사항 정의','인터페이스 명세','specification']),
 ('test_report','시험·검증 보고서','시험 절차, 재현 조건, 결과와 판정을 기록한 문서',ARRAY['시험 결과','시험 계획','시험 보고서','검증 결과','검증 계획','검증 보고서','인수시험','test report']),
 ('meeting','회의록','회의의 논의 사항, 결정과 후속 작업을 기록한 문서',ARRAY['회의록','회의 기록','meeting minutes']),
 ('operations','운영 문서','서비스의 운영 절차와 장애 대응 방법을 정리한 문서',ARRAY['운영 매뉴얼','운영 절차','운영 지침','운영 점검','runbook']),
 ('unclassified','미분류','아직 자료 유형이 지정되지 않은 문서',ARRAY[]::text[]);

ALTER TABLE doc_artcl_txt ADD COLUMN catalog_req_yn boolean NOT NULL DEFAULT false,
  ADD COLUMN catalog_fail_rsn text,
  ADD COLUMN catalog_auto_yn boolean NOT NULL DEFAULT false;
ALTER TABLE doc_artcl_txt ALTER COLUMN catalog_auto_yn SET DEFAULT true;
DROP INDEX doc_artcl_txt_catalog_pending;
CREATE INDEX doc_artcl_txt_catalog_pending ON doc_artcl_txt (catalog_req_yn DESC,artcl_idntfr)
  WHERE prcs_stts_cd='ready' AND catalog_fail_rsn IS NULL
    AND (catalog_req_yn OR (catalog_auto_yn AND catalog_rev_no IS NULL));

CREATE OR REPLACE FUNCTION invalidate_document_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.catalog_rev_no := NULL;
  NEW.catalog_json := NULL;
  NEW.catalog_req_yn := false;
  NEW.catalog_fail_rsn := NULL;
  RETURN NEW;
END;
$$;
