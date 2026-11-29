CREATE TABLE doc_artcl_ver (
  artcl_idntfr uuid NOT NULL REFERENCES doc_artcl,
  cn_ver_no integer NOT NULL CHECK (cn_ver_no >= 0),
  s3_objt_key uuid NOT NULL UNIQUE,
  file_sz bigint NOT NULL CHECK (file_sz >= 0),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
  creatr_acnt_idntfr uuid REFERENCES user_acnt,
  reg_dt timestamptz,
  bckp_sn bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  PRIMARY KEY (artcl_idntfr, cn_ver_no)
);
COMMENT ON TABLE doc_artcl_ver IS '교체 전 파일 버전별 비공개 원본 참조 및 무결성 정보';
COMMENT ON COLUMN doc_artcl_ver.reg_dt IS '이 버전의 원본이 등록된 시각';
COMMENT ON COLUMN doc_artcl_ver.creatr_acnt_idntfr IS '이 버전의 원본을 등록한 계정';
COMMENT ON COLUMN doc_artcl_ver.bckp_sn IS '과거 버전으로 보관된 순서. 용량 초과 시 오래된 항목부터 정리';
