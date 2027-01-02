SELECT jsonb_build_object('id',r.id) ||
 CASE WHEN f.artcl_idntfr IS NOT NULL THEN jsonb_build_object(
   'status','available','name',f.artcl_nm,'size',f.file_sz,
   'registered_at',to_char(f.reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'parent_id',f.up_artcl_idntfr,'location',f.path[1:cardinality(f.path)-1],
   'ancestor_ids',f.ids[1:cardinality(f.ids)-1],'hasThumbnail',t.thmb_img IS NOT NULL)
 ELSE jsonb_build_object('status',CASE WHEN d.artcl_idntfr IS NULL THEN 'unavailable' ELSE 'deleted' END) END
FROM unnest($4::uuid[]) WITH ORDINALITY AS r(id,ord)
LEFT JOIN tree f ON f.artcl_idntfr=r.id AND f.s3_objt_key IS NOT NULL
LEFT JOIN doc_artcl d ON d.artcl_idntfr=r.id AND d.doc_space_idntfr=$1 AND d.s3_objt_key IS NOT NULL
 AND d.del_grp_idntfr IS NOT NULL AND drive_root_allowed($2,$1,d.storage_id,'read')
 AND EXISTS (SELECT FROM object_storage s WHERE s.storage_id=d.storage_id AND s.owner_space_idntfr=$1)
LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.artcl_idntfr
ORDER BY r.ord
