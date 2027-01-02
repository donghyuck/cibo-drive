SELECT jsonb_build_object('id',artcl_idntfr,'name',artcl_nm,'folder',false,'size',file_sz,
 'registered_at',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'location',path[1:cardinality(path)-1],
 'modified_at',(SELECT to_char(max(rcd_dt) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM chg_hstry WHERE trgt_idntfr=artcl_idntfr))
 || CASE WHEN q<>'' THEN jsonb_build_object('matched_title_alias',matched_title_alias) ELSE '{}'::jsonb END
 || CASE WHEN $3 THEN jsonb_build_object('revision',cn_ver_no,'storageId',storage_id) ELSE '{}'::jsonb END
 || CASE WHEN note_match IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('note_match',note_match) END
FROM tree
CROSS JOIN LATERAL (SELECT lower(normalize($4::text,NFC)) AS q, lower(normalize(artcl_nm,NFC)) AS filename) n
LEFT JOIN LATERAL (
 SELECT title AS matched_title_alias FROM doc_artcl_txt catalog
 CROSS JOIN LATERAL (
   SELECT catalog.catalog_json->'bibliography'->>'title' AS title
   UNION ALL
   SELECT jsonb_array_elements_text(catalog.catalog_json->'bibliography'->'titleAliases')
 ) titles
 WHERE q<>'' AND catalog.artcl_idntfr=tree.artcl_idntfr AND catalog.catalog_rev_no=tree.cn_ver_no
 AND (strpos(lower(normalize(title,NFC)),q)>0 OR
   (q ~ '[가-힣]' AND strpos(regexp_replace(lower(normalize(title,NFC)),'[[:space:]]+','','g'),
     regexp_replace(q,'[[:space:]]+','','g'))>0))
 ORDER BY lower(title)=q DESC,title LIMIT 1
) aliases ON true
LEFT JOIN LATERAL (
 SELECT jsonb_build_object('id',d.id,'title',d.title,'snippet',
   substr(d.body,greatest(1,strpos(lower(d.body),split_part(q,' ',1))-48),240)) AS note_match
 FROM document_note d WHERE q<>'' AND d.file_id=tree.artcl_idntfr AND NOT EXISTS (
   SELECT 1 FROM regexp_split_to_table(q, '[[:space:]]+') AS query(term)
   WHERE strpos(lower(normalize(d.title || ' ' || d.body,NFC)),query.term)=0)
 ORDER BY d.updated_at DESC,d.id LIMIT 1
) notes ON true
WHERE s3_objt_key IS NOT NULL AND ($5::uuid IS NULL OR $5=ANY(ids[1:cardinality(ids)-1]))
AND ($8::text IS NULL OR EXISTS (SELECT FROM doc_artcl_txt t
  WHERE t.artcl_idntfr=tree.artcl_idntfr AND t.catalog_rev_no=tree.cn_ver_no
  AND ((t.catalog_json->'keywordKeys') ? normalize($8,NFC) OR (t.catalog_json->'keywordAliases') ? normalize($8,NFC))))
AND (strpos(filename,q)>0 OR matched_title_alias IS NOT NULL OR note_match IS NOT NULL OR
   (q ~ '[가-힣]' AND strpos(regexp_replace(filename,'[[:space:]]+','','g'),regexp_replace(q,'[[:space:]]+','','g'))>0))
ORDER BY CASE WHEN filename=q THEN 0 WHEN regexp_replace(filename,'[.][^.]+$','')=q THEN 1
 WHEN strpos(filename,q)>0 THEN 2 WHEN lower(matched_title_alias)=q THEN 3
 WHEN matched_title_alias IS NOT NULL THEN 4 ELSE 5 END,
 path,artcl_idntfr LIMIT $6 OFFSET $7
