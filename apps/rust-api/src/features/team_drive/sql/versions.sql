WITH file AS (
      SELECT * FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
      AND s3_objt_key IS NOT NULL AND del_grp_idntfr IS NULL AND (NOT $3 OR ai_allowed($2,$1,'read'))
      AND EXISTS (SELECT FROM object_storage s WHERE s.storage_id=doc_artcl.storage_id AND s.owner_space_idntfr=$2)
    ), versions AS (
      SELECT cn_ver_no AS revision, file_sz::float8 AS size,file_sha256 AS sha256,
        CASE WHEN cn_ver_no=0 THEN creatr_acnt_idntfr ELSE h.oprtr_acnt_idntfr END AS author,
        CASE WHEN cn_ver_no=0 THEN coalesce(reg_dt,h.rcd_dt) ELSE h.rcd_dt END AS at,true AS current
      FROM file LEFT JOIN LATERAL (
        SELECT oprtr_acnt_idntfr,rcd_dt FROM chg_hstry WHERE trgt_idntfr=file.artcl_idntfr
        AND ((cn_ver_no=0 AND job_type_cd='file.upload') OR (cn_ver_no>0 AND job_type_cd IN ('file.replace','file.restore')))
        ORDER BY chg_hstry_sn DESC LIMIT 1
      ) h ON true
      UNION ALL
      SELECT v.cn_ver_no,v.file_sz::float8,v.file_sha256,v.creatr_acnt_idntfr,v.reg_dt,false
      FROM doc_artcl_ver v JOIN file USING(artcl_idntfr)
      WHERE EXISTS (SELECT FROM object_storage s WHERE s.storage_id=v.storage_id AND s.owner_space_idntfr=$2)
    ) SELECT jsonb_build_object('revision',revision,'size',size,'sha256',sha256,'at',to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'current',current,'authorEmail',a.user_eml_addr)
 FROM versions LEFT JOIN user_acnt a ON a.acnt_idntfr=versions.author ORDER BY revision DESC
