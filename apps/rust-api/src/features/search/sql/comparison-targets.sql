SELECT to_jsonb(t) FROM (
WITH RECURSIVE tree AS (
 SELECT a.*, ARRAY[a.artcl_nm] AS path, ARRAY[a.artcl_idntfr] AS ids FROM doc_artcl a
 WHERE a.doc_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1) AND NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked')
 UNION ALL
 SELECT a.*,t.path||a.artcl_nm,t.ids||a.artcl_idntfr FROM tree t
 JOIN doc_artcl a ON a.up_artcl_idntfr=t.artcl_idntfr
 WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL
   AND EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=a.storage_id AND owner.owner_space_idntfr=$1) AND NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked')
),
    permitted AS (SELECT t.service_scopes,t.tkn_nm LIKE 'ChatGPT · Web 0.2.7 · %' AS web_catalog,t.oauth_clnt_id='cibo-chatgpt' AS chat_client,t.original_read_yn AS originals,(t.wrt_aprv_yn AND m.team_role_cd IN ('admin','editor')) AS writable,t.edit_aprv_yn AS editable,t.trash_aprv_yn AS trashable,(t.oauth_clnt_id='cibo-chatgpt' AND t.frst_inq_dt IS NULL) AS first_chat_read,a.acnt_stts_cd AS status,t.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.root_acl_enabled
      FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
      WHERE t.tkn_sha256=$3 AND t.expry_dt>now() AND t.pkce_challenge IS NULL),
    names AS MATERIALIZED (
      SELECT f.artcl_idntfr AS id,n.raw,n.separated,
        regexp_replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(regexp_replace(translate(lower(normalize(n.raw,NFC)),'''’‘ʼ＇',''),'[[:space:].:()/_–—-]+',' ','g'),'인공지능','ai'),'에이아이','ai'),'엔지니어링','engineering'),'엔지니어','engineer'),'핸드북','handbook'),'머신러닝','machinelearning'),'딥러닝','deeplearning'),'데이터베이스','database'),'아키텍처','architecture'),'engineer(ing|s)','engineer','g') AS word_key,
        regexp_replace(n.raw,'[[:space:].:()/_-]+','','g') AS compact
      FROM tree f CROSS JOIN LATERAL (SELECT f.artcl_nm AS title UNION ALL SELECT title FROM doc_artcl_txt catalog
    CROSS JOIN LATERAL (
      SELECT catalog.catalog_json->'bibliography'->>'title' AS title
      UNION ALL
      SELECT jsonb_array_elements_text(catalog.catalog_json->'bibliography'->'titleAliases')
    ) titles
    WHERE catalog.artcl_idntfr=f.artcl_idntfr
      AND catalog.catalog_rev_no=f.cn_ver_no AND title IS NOT NULL) titles
      CROSS JOIN LATERAL (SELECT lower(normalize(titles.title,NFC)) AS raw,
        lower(regexp_replace(normalize(titles.title,NFC),'([a-z])([A-Z]{2,})','\1 \2','g')) AS separated) n
      WHERE f.s3_objt_key IS NOT NULL AND drive_root_allowed($4,$1,f.storage_id,'read')
        AND EXISTS(SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
    )
    SELECT q.index AS idx,matched.*
    FROM jsonb_to_recordset($2::jsonb) q(index int,pattern text,terms jsonb,phrase text)
    CROSS JOIN LATERAL (
      SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
        f.storage_id AS "storageId",f.reg_dt AS "registeredAt"
      FROM tree f JOIN (
        SELECT DISTINCT n.id FROM names n
        WHERE CASE WHEN q.pattern IS NOT NULL THEN
          regexp_replace(translate(n.raw,'''’‘ʼ＇',''),'[[:space:]_]+',' ','g') ~ q.pattern
        ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(q.terms) AS hints(rule)
          WHERE NOT (CASE WHEN hints.rule ? 'pattern' THEN n.raw ~ (hints.rule->>'pattern') OR n.separated ~ (hints.rule->>'pattern')
            ELSE strpos(n.compact,hints.rule->>'literal')>0 END
            OR (hints.rule ? 'wordPattern' AND n.word_key ~ (hints.rule->>'wordPattern'))))
        END
      ) matches ON matches.id=f.artcl_idntfr
      ORDER BY strpos(regexp_replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(regexp_replace(lower(normalize(f.artcl_nm,NFC)), '[[:space:]''’‘ʼ＇.:()/_–—-]+','','g'),'인공지능','ai'),'에이아이','ai'),'엔지니어링','engineering'),'엔지니어','engineer'),'핸드북','handbook'),'머신러닝','machinelearning'),'딥러닝','deeplearning'),'데이터베이스','database'),'아키텍처','architecture'),'engineer(ing|s)','engineer','g'),q.phrase)>0 DESC,f.artcl_idntfr LIMIT 7
    ) matched
) t
