SELECT to_jsonb(snapshot) FROM (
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
), permitted AS (SELECT a.acnt_stts_cd AS status,m.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.team_role_cd AS role
  FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
  JOIN doc_space_acs_authrt m ON m.acnt_idntfr=s.acnt_idntfr AND m.doc_space_idntfr=s.active_space_idntfr
  WHERE s.ssn_tkn_sha256=$5 AND s.expry_dt>now()), access AS (
          SELECT ($5::text IS NULL OR EXISTS (
            SELECT 1 FROM permitted WHERE status='active' AND space=$1 AND role='admin'
          )) AS allowed,
          ($4::uuid IS NULL OR EXISTS (
            SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND up_artcl_idntfr IS NULL AND s3_objt_key IS NULL
          )) AS root_exists
        ), current_files AS MATERIALIZED (SELECT a.artcl_idntfr AS id,a.cn_ver_no AS revision,a.artcl_nm AS name,a.path[1:cardinality(a.path)-1] AS location,
        CASE
  WHEN t.prcs_stts_cd='failed' AND t.fail_rsn IN ('암호화된 문서입니다.','암호화된 PDF입니다.') THEN 'encrypted'
  WHEN t.prcs_stts_cd='empty' AND lower(a.artcl_nm) LIKE '%.pdf' THEN 'ocr'
  WHEN t.prcs_stts_cd IS NULL AND lower(substring(a.artcl_nm from '[.][^.]+$')) = ANY(ARRAY['.pdf','.docx','.pptx','.txt','.md','.epub','.xlsx','.xlsm','.csv','.hwpx']) THEN 'unindexed'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) ~ '[.](jpg|jpeg|png|tif|tiff|bmp|webp)$' THEN 'ocr'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) LIKE '%.hwp' THEN 'hwp'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) ~ '[.](zip|7z|rar|tar|gz)$' THEN 'archive'
  ELSE CASE
  WHEN t.prcs_stts_cd='failed' THEN 'extraction_failed'
  WHEN t.prcs_stts_cd='empty' THEN 'empty'
  WHEN t.prcs_stts_cd IS NULL THEN 'missing'
  WHEN t.prcs_stts_cd='processing' THEN 'extracting'
  WHEN t.srch_sctn_list IS NULL THEN 'splitting'
  WHEN t.idx_stts_cd='failed' THEN 'failed'
  WHEN $2::text IS NULL THEN 'disabled'
  WHEN t.idx_stts_cd='ready' AND t.idx_mdl_nm=$2 THEN 'ready'
  WHEN t.idx_mdl_nm IS NOT NULL AND t.idx_mdl_nm<>$2 THEN 'model_changed'
  ELSE 'pending' END END AS status,
        CASE WHEN $5::text IS NULL THEN
          CASE WHEN t.prcs_stts_cd='failed' THEN t.fail_rsn
               WHEN t.idx_stts_cd='failed' THEN t.idx_fail_rsn END
        END AS reason
        FROM tree a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND ($4::uuid IS NULL OR a.ids[1]=$4)
          AND (SELECT allowed AND root_exists FROM access)
        ), selected AS MATERIALIZED (
          SELECT * FROM current_files
          WHERE $7::text[] IS NULL OR status=ANY($7::text[])
          ORDER BY CASE WHEN status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, name, id
          LIMIT $6 OFFSET $3
        ), page AS (
          SELECT f.*, jsonb_array_length(t.srch_sctn_list) AS passages,
            (SELECT count(*)::int FROM doc_sctn_idx i WHERE i.artcl_idntfr=f.id) AS indexed
          FROM selected f
          LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
          ORDER BY CASE WHEN f.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, f.name, f.id

        )
        SELECT access.*,
          coalesce((SELECT json_agg(json_build_object('id',r.artcl_idntfr,'name',s.display_name) ORDER BY s.storage_id)
            FROM tree r JOIN object_storage s USING(storage_id)
            WHERE access.allowed
              AND r.up_artcl_idntfr IS NULL AND r.s3_objt_key IS NULL),'[]') AS roots,
          coalesce((SELECT json_agg(page ORDER BY CASE WHEN page.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, page.name,page.id) FROM page),'[]') AS entries,
          coalesce((SELECT json_object_agg(status,total) FROM (
            SELECT status,count(*)::int AS total FROM current_files GROUP BY status
          ) counts),'{}') AS totals
        FROM access
) snapshot
