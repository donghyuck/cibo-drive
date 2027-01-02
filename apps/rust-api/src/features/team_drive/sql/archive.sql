INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,storage_id,s3_objt_key,file_sz,file_sha256,creatr_acnt_idntfr,reg_dt)
    SELECT a.artcl_idntfr,a.cn_ver_no,a.storage_id,a.s3_objt_key,a.file_sz,a.file_sha256,
      CASE WHEN a.cn_ver_no=0 THEN a.creatr_acnt_idntfr ELSE h.oprtr_acnt_idntfr END,
      CASE WHEN a.cn_ver_no=0 THEN coalesce(a.reg_dt,h.rcd_dt) ELSE h.rcd_dt END
    FROM doc_artcl a LEFT JOIN LATERAL (
      SELECT oprtr_acnt_idntfr,rcd_dt FROM chg_hstry WHERE trgt_idntfr=a.artcl_idntfr
      AND ((a.cn_ver_no=0 AND job_type_cd='file.upload') OR (a.cn_ver_no>0 AND job_type_cd IN ('file.replace','file.restore')))
      ORDER BY chg_hstry_sn DESC LIMIT 1
    ) h ON true WHERE a.artcl_idntfr=$1
