SELECT row_to_json(x) FROM (
WITH RECURSIVE visible AS (
 SELECT d.artcl_idntfr,d.up_artcl_idntfr,d.artcl_nm,d.s3_objt_key,d.file_sz,d.reg_dt,d.cn_ver_no,
        d.manual_doc_type,d.storage_id FROM doc_artcl d
 WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NULL AND EXISTS (SELECT FROM object_storage s WHERE s.storage_id=d.storage_id AND s.owner_space_idntfr=$1)
 AND drive_root_allowed($2,$1,d.storage_id,'read')
 AND (NOT $3 OR NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=d.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked'))
), tree AS (
 SELECT v.*,ARRAY[v.artcl_nm] AS path, ARRAY[v.artcl_idntfr] AS ids FROM visible v WHERE up_artcl_idntfr IS NULL
 UNION ALL
 SELECT v.*,t.path||v.artcl_nm,t.ids||v.artcl_idntfr FROM tree t JOIN visible v ON v.up_artcl_idntfr=t.artcl_idntfr
)
, items AS (SELECT * FROM tree WHERE $4=ANY(ids)),
  links AS (
    SELECT p.folder_id,p.connection_id,p.directory,p.xmin::text AS revision,
      (c.account_id=$2 OR m.team_role_cd='admin') AND m.team_role_cd IN ('editor','admin') AS manage,
      EXISTS(SELECT FROM svn_commit_review r WHERE r.folder_id=p.folder_id AND r.space_id=$1
        AND r.status IN ('running','uncertain')) AS busy
    FROM items i JOIN svn_folder_policy p ON p.folder_id=i.artcl_idntfr AND p.space_id=$1
    JOIN personal_svn_connection c ON c.id=p.connection_id
    LEFT JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
  )
  SELECT i.artcl_nm,i.up_artcl_idntfr,
    (SELECT count(*)::int FROM items WHERE s3_objt_key IS NULL AND artcl_idntfr<>$4) folders,
    (SELECT count(*)::int FROM items WHERE s3_objt_key IS NOT NULL) files,
    (SELECT json_agg(l ORDER BY folder_id) FROM links l) links
  FROM items i WHERE i.artcl_idntfr=$4 AND i.s3_objt_key IS NULL
) x
