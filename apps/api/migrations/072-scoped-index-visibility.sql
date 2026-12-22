-- Derived search rows must still inherit the current parent document's RLS
-- visibility. Use an uncorrelated membership subquery, so PostgreSQL can
-- build the authorized document ID set once instead of running the parent
-- lookup and permission function for every matching passage/vector.
ALTER POLICY scoped_document ON doc_artcl_txt
  USING (artcl_idntfr IN (SELECT a.artcl_idntfr FROM doc_artcl a));
ALTER POLICY scoped_document ON doc_cmp_sctn
  USING (artcl_idntfr IN (SELECT a.artcl_idntfr FROM doc_artcl a));
ALTER POLICY scoped_document ON doc_sctn_prefix
  USING (artcl_idntfr IN (SELECT a.artcl_idntfr FROM doc_artcl a));
ALTER POLICY scoped_document ON doc_sctn_idx
  USING (artcl_idntfr IN (SELECT a.artcl_idntfr FROM doc_artcl a));
COMMENT ON POLICY scoped_document ON doc_sctn_idx IS '072: uncorrelated visible parent document set';
