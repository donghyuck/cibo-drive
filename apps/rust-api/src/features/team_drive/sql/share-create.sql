INSERT INTO team_file_share(file_id,space_id,creator_id,revision,token_hash,expires_at,allow_download)
      SELECT a.artcl_idntfr,a.doc_space_idntfr,m.acnt_idntfr,a.cn_ver_no,$4,$5::text::timestamptz,$6
      FROM doc_artcl a JOIN object_storage o USING(storage_id)
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=a.doc_space_idntfr
      JOIN user_acnt u ON u.acnt_idntfr=m.acnt_idntfr
      WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND o.owner_space_idntfr=$2
        AND m.acnt_idntfr=$3 AND m.team_role_cd IN ('admin','editor') AND u.acnt_stts_cd='active'
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND $5::text::timestamptz>now()
      FOR SHARE OF a,m,u RETURNING id
