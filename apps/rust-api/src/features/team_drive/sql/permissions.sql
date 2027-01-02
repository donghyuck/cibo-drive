SELECT to_jsonb(x) FROM ( SELECT f.artcl_idntfr id,f.up_artcl_idntfr parent,f.artcl_nm name,f.cn_ver_no revision,
    f.file_sz::float8 size,f.s3_objt_key AS key,f.storage_id,
    auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'create') AND drive_root_allowed(auth.member,$1,f.storage_id,'create') AS create_ok,
    auth.editable AND auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'update') AND drive_root_allowed(auth.member,$1,f.storage_id,'update') AS update_ok,
    auth.trashable AND auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'delete') AND drive_root_allowed(auth.member,$1,f.storage_id,'delete') AS delete_ok,
    auth.originals OR (coalesce(auth.chat_client,false) AND auth.writable AND auth.editable AND ai_allowed($1,f.artcl_idntfr,'update') AND drive_root_allowed(auth.member,$1,f.storage_id,'update')
    AND EXISTS(SELECT 1 FROM ai_folder_policy p JOIN doc_space_acs_authrt m ON m.acnt_idntfr=p.chatgpt_reader AND m.doc_space_idntfr=p.space_id
    WHERE p.space_id=$1 AND p.folder_id=ANY(f.ids) AND p.mode='work' AND p.chatgpt_reader=auth.member AND m.team_role_cd='admin')) AS original_ok
    FROM tree f JOIN object_storage s USING(storage_id)
    JOIN (SELECT t.service_scopes,t.tkn_nm LIKE 'ChatGPT · Web 0.2.7 · %' AS web_catalog,t.oauth_clnt_id='cibo-chatgpt' AS chat_client,t.original_read_yn AS originals,(t.wrt_aprv_yn AND m.team_role_cd IN ('admin','editor')) AS writable,t.edit_aprv_yn AS editable,t.trash_aprv_yn AS trashable,(t.oauth_clnt_id='cibo-chatgpt' AND t.frst_inq_dt IS NULL) AS first_chat_read,a.acnt_stts_cd AS status,t.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.root_acl_enabled
      FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
      WHERE t.tkn_sha256=$5 AND t.expry_dt>now() AND t.pkce_challenge IS NULL) auth ON auth.space=$1 AND auth.member IS NOT NULL AND auth.status='active'
    WHERE f.artcl_idntfr=$4) x
