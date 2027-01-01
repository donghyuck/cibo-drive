WITH RECURSIVE visible AS (
 SELECT d.artcl_idntfr,d.up_artcl_idntfr,d.artcl_nm,d.s3_objt_key,d.file_sz,d.reg_dt,d.cn_ver_no,
        d.storage_id FROM doc_artcl d
 WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NULL AND d.storage_id=1
 AND drive_root_allowed($2,$1,d.storage_id,'read')
 AND (NOT $3 OR NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=d.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked'))
), tree AS (
 SELECT v.*,ARRAY[v.artcl_nm] AS path, ARRAY[v.artcl_idntfr] AS ids FROM visible v WHERE up_artcl_idntfr IS NULL
 UNION ALL
 SELECT v.*,t.path||v.artcl_nm,t.ids||v.artcl_idntfr FROM tree t JOIN visible v ON v.up_artcl_idntfr=t.artcl_idntfr
)
SELECT jsonb_build_object('id',artcl_idntfr,'name',artcl_nm,'folder',false,'size',file_sz,
 'registered_at',reg_dt,'location',path[1:cardinality(path)-1],'matched_title_alias',NULL,
 'modified_at',(SELECT max(rcd_dt) FROM chg_hstry WHERE trgt_idntfr=artcl_idntfr))
 || CASE WHEN $3 THEN jsonb_build_object('revision',cn_ver_no,'storageId',storage_id) ELSE '{}'::jsonb END
FROM tree WHERE s3_objt_key IS NOT NULL AND ($5::uuid IS NULL OR $5=ANY(ids[1:cardinality(ids)-1]))
AND strpos(lower(normalize(artcl_nm,NFC)),lower(normalize($4,NFC)))>0
ORDER BY CASE WHEN lower(artcl_nm)=lower($4) THEN 0 WHEN regexp_replace(lower(artcl_nm),'[.][^.]+$','')=lower($4) THEN 1 ELSE 2 END,
 path,artcl_idntfr LIMIT $6 OFFSET $7
