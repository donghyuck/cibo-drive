-- Lifetime counters cannot be backfilled into days. Keep the coverage boundary.
CREATE TABLE embed_daily_usage (
  LIKE embed_use_stats INCLUDING DEFAULTS,
  usage_day date NOT NULL,
  FOREIGN KEY (doc_space_idntfr) REFERENCES doc_space,
  PRIMARY KEY (doc_space_idntfr,usage_day,provider_nm,mdl_nm,dimension_cnt,usage_type_cd)
);
GRANT SELECT, INSERT, UPDATE ON embed_daily_usage TO cibo_drive_scoped;
