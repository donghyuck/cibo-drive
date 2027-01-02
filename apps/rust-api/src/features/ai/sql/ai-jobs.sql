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
, scope AS (SELECT artcl_idntfr FROM tree WHERE $4::uuid=ANY(ids)),
    jobs AS (SELECT j.id FROM ai_job j WHERE j.space_id=$1 AND EXISTS(
      SELECT FROM ai_event e WHERE e.job_id=j.id AND (e.file_id IN (SELECT * FROM scope)
       OR e.before_state->>'parent'=$4::uuid::text OR e.after_state->>'parent'=$4::uuid::text))
      ORDER BY j.created_at DESC LIMIT 20)
    SELECT j.id,j.title,j.client_name AS client,to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,a.user_eml_addr AS author,
      (j.actor=$2 OR $5) AS "canRestore",json_agg(json_build_object('id',e.id,'action',e.action,'fileId',e.file_id,
        'before',e.before_state,'after',e.after_state,'restored',e.restored_at,'svnRevision',e.svn_revision) ORDER BY e.created_at DESC) AS changes
    FROM jobs JOIN ai_job j USING(id) JOIN user_acnt a ON a.acnt_idntfr=j.actor JOIN ai_event e ON e.job_id=j.id
    GROUP BY j.id,a.user_eml_addr ORDER BY j.created_at DESC
) x
