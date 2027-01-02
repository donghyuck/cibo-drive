WITH RECURSIVE tree AS (
 SELECT a.*, ARRAY[a.artcl_nm] AS path, ARRAY[a.artcl_idntfr] AS ids FROM doc_artcl a
 WHERE a.doc_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1)
 UNION ALL
 SELECT a.*,t.path||a.artcl_nm,t.ids||a.artcl_idntfr FROM tree t
 JOIN doc_artcl a ON a.up_artcl_idntfr=t.artcl_idntfr
 WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1)
),
    permitted AS (SELECT a.acnt_stts_cd AS status,m.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.team_role_cd AS role
  FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
  JOIN doc_space_acs_authrt m ON m.acnt_idntfr=s.acnt_idntfr AND m.doc_space_idntfr=s.active_space_idntfr
  WHERE s.ssn_tkn_sha256=$5 AND s.expry_dt>now()),
