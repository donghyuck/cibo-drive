SELECT json_build_object('id',a.acnt_idntfr,'email',a.user_eml_addr,'status',a.acnt_stts_cd,
 'role',coalesce(m.team_role_cd,a.role_cd),'service_role',a.role_cd,'subject',a.oidc_subject,
 'picture',s.prfl_img_url,'space_id',m.doc_space_idntfr,'purge',m.trash_purge_yn,
 'root_acl_enabled',m.root_acl_enabled,'onboarding_pending',a.onboarding_seen_at IS NULL,
 'teams',coalesce((SELECT json_agg(json_build_object('id',m2.doc_space_idntfr,'name',sp.doc_space_nm)
 ORDER BY m2.default_yn DESC,sp.doc_space_idntfr) FROM doc_space_acs_authrt m2 JOIN doc_space sp USING(doc_space_idntfr)
 WHERE m2.acnt_idntfr=a.acnt_idntfr),'[]'::json))
FROM user_acnt a JOIN lgn_ssn s USING(acnt_idntfr) LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=$2
WHERE a.acnt_idntfr=$1 AND s.ssn_tkn_sha256=$3 AND s.expry_dt>now()
