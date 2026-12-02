ALTER TABLE doc_cmp_sctn ADD COLUMN search_body text;
CREATE INDEX doc_cmp_sctn_body_queue ON doc_cmp_sctn(artcl_idntfr,sctn_sn)
  WHERE search_body IS NULL AND passage->>'text' IS NOT NULL;

CREATE FUNCTION prepare_passage_search_body() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_body := lower(normalize(NEW.passage->>'text',NFC));
  RETURN NEW;
END;
$$;
CREATE TRIGGER prepare_passage_search_body BEFORE INSERT OR UPDATE OF passage ON doc_cmp_sctn
FOR EACH ROW EXECUTE FUNCTION prepare_passage_search_body();
