WITH excess AS (
      SELECT cn_ver_no FROM doc_artcl_ver WHERE artcl_idntfr=$1
      ORDER BY cn_ver_no DESC OFFSET (SELECT history_count FROM doc_space JOIN doc_artcl USING(doc_space_idntfr) WHERE artcl_idntfr=$1)
    ), removed AS (
      DELETE FROM doc_artcl_ver WHERE artcl_idntfr=$1 AND cn_ver_no IN (SELECT cn_ver_no FROM excess) AND NOT EXISTS (SELECT FROM ai_job_file p JOIN ai_job j ON j.id=p.job_id
    WHERE p.file_id=doc_artcl_ver.artcl_idntfr AND p.base_version=doc_artcl_ver.cn_ver_no
      AND j.active_until>now() AND j.closed_at IS NULL AND j.explicit_job)
      RETURNING storage_id,s3_objt_key
    ) INSERT INTO objt_del_wait(storage_id,s3_objt_key) SELECT storage_id,s3_objt_key::text FROM removed
