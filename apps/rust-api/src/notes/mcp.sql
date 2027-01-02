SELECT jsonb_build_object(
 'id',d.id,'fileId',d.file_id,'fileName',f.artcl_nm,'path',f.path[1:cardinality(f.path)-1],
 'authorId',d.author_id,'author',u.user_eml_addr,'title',d.title,'body',d.body,
 'sourceUrl',d.source_url,'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'sourceType','document_note','sourceLabel',f.artcl_nm||' · 문서 노트 · '||d.title,
 'citationUrl',$8::text||'/notes?id='||d.id)
FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr
LEFT JOIN user_acnt u ON u.acnt_idntfr=d.author_id
WHERE f.s3_objt_key IS NOT NULL AND ($5::uuid IS NULL OR d.file_id=$5)
 AND ($6::uuid IS NULL OR $6=ANY(f.ids))
 AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(lower(normalize(trim($4::text),NFC)), '[[:space:]]+') AS query(term)
   WHERE strpos(lower(normalize(d.title||' '||d.body,NFC)),query.term)=0)
ORDER BY d.updated_at DESC,d.id LIMIT $7
