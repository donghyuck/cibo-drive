WITH newest AS (
      SELECT bckp_sn, sum(file_sz) OVER (ORDER BY bckp_sn DESC) AS used FROM doc_artcl_ver
    ), removed AS (
      DELETE FROM doc_artcl_ver WHERE bckp_sn IN (SELECT bckp_sn FROM newest WHERE used > $1) AND NOT EXISTS (SELECT FROM ai_job_file p JOIN ai_job j ON j.id=p.job_id
    WHERE p.file_id=doc_artcl_ver.artcl_idntfr AND p.base_version=doc_artcl_ver.cn_ver_no
      AND j.active_until>now() AND j.closed_at IS NULL AND j.explicit_job)
      RETURNING storage_id,s3_objt_key
    ) INSERT INTO objt_del_wait(storage_id,s3_objt_key) SELECT storage_id,s3_objt_key::text FROM removed
