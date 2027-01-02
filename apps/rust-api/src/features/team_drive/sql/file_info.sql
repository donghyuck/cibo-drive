SELECT jsonb_build_object(
 'name',f.artcl_nm,'size',f.file_sz,
 'registered_at',to_char(f.reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'location',f.path[1:cardinality(f.path)-1],
 'knowledge_state',CASE
    WHEN t.prcs_stts_cd='failed' THEN 'extraction_failed'
    WHEN t.prcs_stts_cd='empty' THEN 'empty'
    WHEN t.prcs_stts_cd IS NULL THEN 'missing'
    WHEN t.prcs_stts_cd='processing' THEN 'extracting'
    WHEN t.srch_sctn_list IS NULL THEN 'splitting'
    WHEN t.idx_stts_cd='failed' THEN 'failed'
    WHEN $5::text IS NULL THEN 'disabled'
    WHEN t.idx_stts_cd='ready' AND t.idx_mdl_nm=$5 THEN 'ready'
    WHEN t.idx_mdl_nm IS NOT NULL AND t.idx_mdl_nm<>$5 THEN 'model_changed'
    ELSE 'pending' END)
FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL
