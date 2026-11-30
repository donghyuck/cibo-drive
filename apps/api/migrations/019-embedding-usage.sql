CREATE TABLE embed_use_stats (
  doc_space_idntfr integer NOT NULL REFERENCES doc_space,
  provider_nm text NOT NULL, mdl_nm text NOT NULL, dimension_cnt integer NOT NULL,
  usage_type_cd text NOT NULL, request_cnt bigint NOT NULL, token_cnt bigint NOT NULL,
  unknown_token_cnt bigint NOT NULL, priced_request_cnt bigint NOT NULL, cost_usd numeric NOT NULL,
  first_use_dt timestamptz NOT NULL DEFAULT now(), last_use_dt timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd)
);
COMMENT ON TABLE embed_use_stats IS '공간·제공자·모델·차원·용도별 임베딩 누적 사용량. 원문과 질문은 저장하지 않는다.';
COMMENT ON COLUMN embed_use_stats.unknown_token_cnt IS '토큰 수가 제공되지 않은 요청 수';
