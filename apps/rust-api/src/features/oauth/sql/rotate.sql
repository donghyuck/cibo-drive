UPDATE mcp_acs_tkn t SET tkn_sha256=$3, expry_dt=now()+interval '1 hour',
 rfrsh_tkn_sha256=$4, rfrsh_expry_dt=now()+interval '90 days',
 pkce_challenge=NULL,oauth_redirect_url=NULL
WHERE t.oauth_rsrc_url=$2 AND t.oauth_clnt_id=$5
AND CASE WHEN $6::boolean THEN t.rfrsh_tkn_sha256=$1 AND t.rfrsh_expry_dt>now()
 ELSE t.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge=$7 AND t.oauth_redirect_url=$8 END
AND EXISTS (SELECT 1 FROM user_acnt a WHERE a.acnt_idntfr=t.acnt_idntfr AND a.acnt_stts_cd='active'
 AND (t.personal_mail_yn OR (t.doc_space_idntfr IS NULL AND t.oauth_clnt_id IS DISTINCT FROM 'cibo-knowledge')
 OR EXISTS (SELECT FROM doc_space_acs_authrt m WHERE m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr)))
RETURNING t.tkn_idntfr,t.wrt_aprv_yn,t.edit_aprv_yn,t.trash_aprv_yn,t.service_scopes
