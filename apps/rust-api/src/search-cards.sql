SELECT jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'size',f.file_sz,'folder',f.s3_objt_key IS NULL,
  'registered_at',to_char(f.reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'project',d.project_nm,
  'thumbnail',CASE WHEN t.artcl_idntfr IS NOT NULL THEN jsonb_build_object(
    'image',t.thmb_img IS NOT NULL,'excerpt',t.thmb_cn,'pending',NOT t.thmb_prcs_yn) END,
  'document_type',CASE WHEN f.s3_objt_key IS NOT NULL THEN coalesce(f.manual_doc_type,cat->>'type',
    CASE WHEN t.artcl_idntfr IS NOT NULL AND lower(f.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified') END,
  'keywords',CASE WHEN t.artcl_idntfr IS NOT NULL THEN coalesce(cat->'keywords','[]'::jsonb) END,
  'knowledge_state',CASE WHEN f.s3_objt_key IS NOT NULL THEN CASE
    WHEN t.prcs_stts_cd='failed' THEN 'extraction_failed'
    WHEN t.prcs_stts_cd='empty' THEN 'empty'
    WHEN t.prcs_stts_cd IS NULL THEN 'missing'
    WHEN t.prcs_stts_cd='processing' THEN 'extracting'
    WHEN t.srch_sctn_list IS NULL THEN 'splitting'
    WHEN t.idx_stts_cd='failed' THEN 'failed'
    WHEN $5::text IS NULL THEN 'disabled'
    WHEN t.idx_stts_cd='ready' AND t.idx_mdl_nm=$5 THEN 'ready'
    WHEN t.idx_mdl_nm IS NOT NULL AND t.idx_mdl_nm<>$5 THEN 'model_changed'
    ELSE 'pending' END END)
 || jsonb_build_object('parent_id',f.up_artcl_idntfr,'location',f.path[1:cardinality(f.path)-1],
    'note_count',(SELECT count(*) FROM document_note dn WHERE dn.file_id=f.artcl_idntfr),
    'modified_at',(SELECT to_char(max(rcd_dt) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM chg_hstry WHERE trgt_idntfr=f.artcl_idntfr))
 || CASE WHEN $10 THEN jsonb_build_object('ancestor_ids',f.ids[1:cardinality(f.ids)-1]) ELSE '{}'::jsonb END
 || CASE WHEN q<>'' THEN jsonb_build_object('matched_title_alias',matched_title_alias) ELSE '{}'::jsonb END
 || CASE WHEN note_match IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('note_match',note_match) END
FROM tree f
 JOIN doc_artcl d ON d.artcl_idntfr=f.artcl_idntfr
 LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.artcl_idntfr
 CROSS JOIN LATERAL (SELECT CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json END AS cat) current_catalog
CROSS JOIN LATERAL (SELECT lower(normalize($6::text,NFC)) AS q, lower(normalize(f.artcl_nm,NFC)) AS filename) n
LEFT JOIN LATERAL (
 SELECT title AS matched_title_alias FROM doc_artcl_txt catalog
 CROSS JOIN LATERAL (
   SELECT catalog.catalog_json->'bibliography'->>'title' AS title
   UNION ALL
   SELECT jsonb_array_elements_text(catalog.catalog_json->'bibliography'->'titleAliases')
 ) titles
 WHERE q<>'' AND catalog.artcl_idntfr=f.artcl_idntfr AND catalog.catalog_rev_no=f.cn_ver_no
 AND (strpos(lower(normalize(title,NFC)),q)>0 OR
   (q ~ '[가-힣]' AND strpos(regexp_replace(lower(normalize(title,NFC)),'[[:space:]]+','','g'),
     regexp_replace(q,'[[:space:]]+','','g'))>0))
 ORDER BY lower(title)=q DESC,title LIMIT 1
) aliases ON true
LEFT JOIN LATERAL (
 SELECT jsonb_build_object('id',d.id,'title',d.title,'snippet',
   substr(d.body,greatest(1,strpos(lower(d.body),split_part(q,' ',1))-48),240)) AS note_match
 FROM document_note d WHERE NOT $9 AND q<>'' AND d.file_id=f.artcl_idntfr AND NOT EXISTS (
   SELECT 1 FROM regexp_split_to_table(q, '[[:space:]]+') AS query(term)
   WHERE strpos(lower(normalize(d.title || ' ' || d.body,NFC)),query.term)=0)
 ORDER BY d.updated_at DESC,d.id LIMIT 1
) notes ON true
WHERE f.up_artcl_idntfr IS NOT NULL AND (f.s3_objt_key IS NOT NULL OR ($10 AND $7::text IS NULL))
AND ($4::uuid IS NULL OR $4=ANY(f.ids[1:cardinality(f.ids)-1]))
AND ($7::text IS NULL OR CASE WHEN $9 THEN EXISTS (
 SELECT FROM files x WHERE x.id=f.artcl_idntfr
 AND EXISTS (SELECT FROM jsonb_array_elements_text(x.primary_topics) p(label) WHERE lower(p.label)=lower(normalize($7,NFC)))
 AND ($8::text IS NULL OR EXISTS (
   SELECT FROM jsonb_array_elements_text(x.primary_topics || x.secondary_topics) r(label)
   WHERE lower(r.label)=lower(normalize($8,NFC)))))
 ELSE (cat->'keywordKeys') ? lower(normalize($7,NFC)) OR (cat->'keywordAliases') ? lower(normalize($7,NFC)) END)
AND (strpos(filename,q)>0 OR matched_title_alias IS NOT NULL OR note_match IS NOT NULL OR
   (q ~ '[가-힣]' AND strpos(regexp_replace(filename,'[[:space:]]+','','g'),regexp_replace(q,'[[:space:]]+','','g'))>0))
ORDER BY CASE WHEN filename=q THEN 0 WHEN regexp_replace(filename,'[.][^.]+$','')=q THEN 1
 WHEN strpos(filename,q)>0 THEN 2 WHEN lower(matched_title_alias)=q THEN 3
 WHEN matched_title_alias IS NOT NULL THEN 4 ELSE 5 END,
 f.path,f.artcl_idntfr
