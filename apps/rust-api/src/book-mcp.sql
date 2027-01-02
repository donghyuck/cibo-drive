WITH RECURSIVE tree AS (
 SELECT a.*, ARRAY[a.artcl_nm] AS path, ARRAY[a.artcl_idntfr] AS ids FROM doc_artcl a
 WHERE a.doc_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1) AND NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked')
 UNION ALL
 SELECT a.*,t.path||a.artcl_nm,t.ids||a.artcl_idntfr FROM tree t
 JOIN doc_artcl a ON a.up_artcl_idntfr=t.artcl_idntfr
 WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1) AND NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked')
),
    permitted AS (SELECT t.service_scopes,t.tkn_nm LIKE 'ChatGPT · Web 0.2.7 · %' AS web_catalog,t.oauth_clnt_id='cibo-chatgpt' AS chat_client,t.original_read_yn AS originals,(t.wrt_aprv_yn AND m.team_role_cd IN ('admin','editor')) AS writable,t.edit_aprv_yn AS editable,t.trash_aprv_yn AS trashable,(t.oauth_clnt_id='cibo-chatgpt' AND t.frst_inq_dt IS NULL) AS first_chat_read,a.acnt_stts_cd AS status,t.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.root_acl_enabled
      FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
      WHERE t.tkn_sha256=$5 AND t.expry_dt>now() AND t.pkce_challenge IS NULL),
