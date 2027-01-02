, current_folder AS (
 SELECT artcl_idntfr AS id,artcl_nm AS name,up_artcl_idntfr AS parent_id FROM tree
 WHERE s3_objt_key IS NULL AND CASE WHEN $4::uuid IS NULL THEN up_artcl_idntfr IS NULL ELSE artcl_idntfr=$4 END
 ORDER BY storage_id,artcl_idntfr LIMIT 1
), items AS (
 SELECT f.artcl_idntfr AS id,f.artcl_nm AS name,f.s3_objt_key IS NULL AS folder,f.file_sz AS size,
 to_char(f.reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS registered_at,
 CASE WHEN f.s3_objt_key IS NULL THEN (SELECT count(*) FROM tree t WHERE f.artcl_idntfr=ANY(t.ids) AND t.s3_objt_key IS NOT NULL) END AS file_count
 FROM tree f JOIN current_folder c ON f.up_artcl_idntfr=c.id
 ORDER BY folder DESC,f.artcl_nm,f.artcl_idntfr LIMIT $5 OFFSET $6
)
SELECT jsonb_build_object('folder',to_jsonb(c),'entries',coalesce((SELECT jsonb_agg(items ORDER BY folder DESC,name,id) FROM items),'[]'))
 || CASE WHEN $4 IS NULL THEN jsonb_build_object('roots',coalesce((
 SELECT jsonb_agg(jsonb_build_object('id',a.artcl_idntfr,'storageId',a.storage_id,'name',s.display_name,
 'folderName',a.artcl_nm,'provider',coalesce(s.provider,'oci'),'writesPaused',s.writes_paused) ORDER BY a.storage_id)
 FROM tree a JOIN object_storage s USING(storage_id) WHERE a.up_artcl_idntfr IS NULL AND s.owner_space_idntfr=$1
 AND ai_allowed($1,a.artcl_idntfr,'read')),'[]')) ELSE '{}'::jsonb END
FROM current_folder c
