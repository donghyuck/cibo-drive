, current_folder AS (
 SELECT * FROM tree f WHERE s3_objt_key IS NULL AND
   CASE WHEN $4::uuid IS NULL THEN up_artcl_idntfr IS NULL ELSE f.artcl_idntfr=$4 END
 ORDER BY storage_id,artcl_idntfr LIMIT 1
), entries AS (
 SELECT f.artcl_nm,f.artcl_idntfr,f.s3_objt_key IS NULL AS folder,
 jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'size',f.file_sz,'folder',f.s3_objt_key IS NULL,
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
 || jsonb_strip_nulls(jsonb_build_object(
   'labelIds',(SELECT jsonb_agg(label_id) FROM team_item_label l WHERE l.space_id=$1 AND l.item_id=f.artcl_idntfr),
   'note_count',(SELECT nullif(count(*),0) FROM document_note n WHERE n.file_id=f.artcl_idntfr),
   'file_count',CASE WHEN f.s3_objt_key IS NULL THEN (SELECT count(*) FROM tree z
      WHERE f.artcl_idntfr=ANY(z.ids) AND z.s3_objt_key IS NOT NULL) END)) AS card
 FROM tree f JOIN current_folder c ON f.up_artcl_idntfr=c.artcl_idntfr
 JOIN doc_artcl d ON d.artcl_idntfr=f.artcl_idntfr
 LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.artcl_idntfr
 CROSS JOIN LATERAL (SELECT CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json END AS cat) catalog
)
SELECT jsonb_build_object('current',jsonb_build_object('id',c.artcl_idntfr,'parent_id',c.up_artcl_idntfr,'name',c.artcl_nm),
 'entries',coalesce((SELECT jsonb_agg(card ORDER BY folder DESC,artcl_nm,artcl_idntfr) FROM entries),'[]'),
 'uploadLimitMiB',s.file_upld_lmt_mib)
 || CASE WHEN m.root_acl_enabled THEN jsonb_build_object('permissions',jsonb_build_object(
   'read',drive_root_allowed($2,$1,c.storage_id,'read'),'create',drive_root_allowed($2,$1,c.storage_id,'create'),
   'update',drive_root_allowed($2,$1,c.storage_id,'update'),'delete',drive_root_allowed($2,$1,c.storage_id,'delete')))
 ELSE '{}'::jsonb END
 FROM current_folder c JOIN doc_space s ON s.doc_space_idntfr=$1
 JOIN doc_space_acs_authrt m ON m.acnt_idntfr=$2 AND m.doc_space_idntfr=$1
