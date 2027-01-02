SELECT to_jsonb(x) FROM (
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
 SELECT u.conflict_id AS id,u.artcl_nm AS name FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
    JOIN tree a ON a.artcl_idntfr=u.repl_artcl_idntfr WHERE t.acnt_idntfr=$2 AND t.doc_space_idntfr=$1 AND $4::uuid=ANY(a.ids)
    AND u.conflict_id IS NOT NULL AND u.expry_dt>now() AND t.expry_dt>now() AND a.cn_ver_no=(u.conflict->>'revision')::int
) x
