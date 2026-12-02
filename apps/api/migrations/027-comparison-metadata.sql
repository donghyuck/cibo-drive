CREATE FUNCTION comparison_source_metadata(sections jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN jsonb_build_object(
  'segments', jsonb_array_length(sections),
  'title', sections->0->>'documentTitle',
  'author', sections->0->>'author',
  'outline', sections->0->'documentOutline',
  'headings', (
    SELECT coalesce(jsonb_agg(heading), '[]'::jsonb)
    FROM (
      SELECT DISTINCT concat_ws(' ', part->>'chapterTitle', part->>'tocPath', part->>'documentOutline') AS heading
      FROM jsonb_array_elements(sections) part
      WHERE part ?| ARRAY['chapterTitle','tocPath','documentOutline']
    ) distinct_headings
  )
);

ALTER TABLE doc_artcl_txt ADD COLUMN cmp_src_meta jsonb;

CREATE FUNCTION sync_comparison_source_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.cmp_src_meta := comparison_source_metadata(NEW.src_sctn_list);
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_comparison_metadata
BEFORE INSERT OR UPDATE OF src_sctn_list ON doc_artcl_txt
FOR EACH ROW EXECUTE FUNCTION sync_comparison_source_metadata();

UPDATE doc_artcl_txt SET cmp_src_meta=comparison_source_metadata(src_sctn_list)
WHERE src_sctn_list IS NOT NULL;
