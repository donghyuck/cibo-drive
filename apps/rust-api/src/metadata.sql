SELECT jsonb_build_object('name',f.artcl_nm,'path',f.path,'revision',f.cn_ver_no,'parentId',f.up_artcl_idntfr,
 'fileId',f.artcl_idntfr,'type',coalesce(lower(substring(f.artcl_nm from '[.]([^.]+)$')),''),
 'extraction_status',coalesce(t.prcs_stts_cd,CASE WHEN lower(f.artcl_nm) LIKE '%.xlsx' THEN 'unindexed' ELSE 'unsupported' END),
 'documentType',coalesce(f.manual_doc_type,cat->>'type',CASE WHEN lower(f.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified'),
 'keywords',coalesce(cat->'keywords','[]'::jsonb),
 'modified_at',(SELECT to_char(max(rcd_dt) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM chg_hstry WHERE trgt_idntfr=f.artcl_idntfr)),
 f.s3_objt_key
FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
 CROSS JOIN LATERAL (SELECT CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json END AS cat) c
WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL AND f.storage_id=1
