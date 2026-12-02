ALTER TABLE doc_artcl_txt ADD COLUMN cmp_sctn_ready boolean NOT NULL DEFAULT false;

CREATE TABLE doc_cmp_sctn (
  artcl_idntfr uuid NOT NULL REFERENCES doc_artcl_txt ON DELETE CASCADE,
  sctn_sn integer NOT NULL CHECK (sctn_sn >= 0),
  unit text,
  start_pos text,
  passage jsonb NOT NULL,
  navigation boolean,
  PRIMARY KEY (artcl_idntfr,sctn_sn)
);

CREATE INDEX doc_artcl_txt_cmp_queue ON doc_artcl_txt(artcl_idntfr)
  WHERE NOT cmp_sctn_ready AND prcs_stts_cd='ready' AND srch_sctn_list IS NOT NULL;

CREATE FUNCTION invalidate_comparison_passages() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM doc_cmp_sctn WHERE artcl_idntfr=OLD.artcl_idntfr;
  NEW.cmp_sctn_ready := false;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_comparison_passages BEFORE UPDATE OF srch_sctn_list,prcs_stts_cd ON doc_artcl_txt
FOR EACH ROW WHEN (OLD.srch_sctn_list IS DISTINCT FROM NEW.srch_sctn_list OR OLD.prcs_stts_cd IS DISTINCT FROM NEW.prcs_stts_cd)
EXECUTE FUNCTION invalidate_comparison_passages();
