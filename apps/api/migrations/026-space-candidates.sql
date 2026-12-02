-- Avoid fetching the full (usually TOASTed) embedding for every passage.
CREATE TABLE doc_sctn_prefix (
  artcl_idntfr uuid NOT NULL,
  sctn_sn integer NOT NULL,
  dims integer NOT NULL,
  prefix real[] NOT NULL,
  PRIMARY KEY (artcl_idntfr,sctn_sn),
  FOREIGN KEY (artcl_idntfr,sctn_sn) REFERENCES doc_sctn_idx ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE FUNCTION sync_passage_prefix() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.emb_vctr)>128 THEN
    INSERT INTO doc_sctn_prefix VALUES (NEW.artcl_idntfr,NEW.sctn_sn,cardinality(NEW.emb_vctr),NEW.emb_vctr[1:128])
    ON CONFLICT (artcl_idntfr,sctn_sn) DO UPDATE SET dims=EXCLUDED.dims,prefix=EXCLUDED.prefix;
  ELSIF TG_OP='UPDATE' THEN
    DELETE FROM doc_sctn_prefix WHERE artcl_idntfr=NEW.artcl_idntfr AND sctn_sn=NEW.sctn_sn;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_passage_prefix AFTER INSERT OR UPDATE OF emb_vctr ON doc_sctn_idx
FOR EACH ROW EXECUTE FUNCTION sync_passage_prefix();
INSERT INTO doc_sctn_prefix SELECT artcl_idntfr,sctn_sn,cardinality(emb_vctr),emb_vctr[1:128]
FROM doc_sctn_idx WHERE cardinality(emb_vctr)>128;
ANALYZE doc_sctn_prefix;
CREATE INDEX doc_cmp_sctn_terms ON doc_cmp_sctn USING gin(to_tsvector('simple',search_body));
