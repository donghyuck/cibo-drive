SELECT jsonb_build_object('name',u.artcl_nm,'revision',u.conflict->'revision',
    'items',u.conflict->'previews','count',u.conflict->'count',
    'expires',to_char(u.expry_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
 JOIN doc_artcl a ON a.artcl_idntfr=u.repl_artcl_idntfr
 WHERE u.conflict_id=$1 AND u.expry_dt>now() AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3
 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND t.edit_aprv_yn AND t.original_read_yn
 AND a.doc_space_idntfr=$3 AND a.del_grp_idntfr IS NULL AND a.cn_ver_no=(u.conflict->>'revision')::int
 AND ai_allowed($3,a.artcl_idntfr,'update')
