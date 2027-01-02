, topics AS MATERIALIZED (
      SELECT t.id,lower(t.label) AS key,min(t.label) AS label,bool_or(t.primary_topic) AS primary_topic
      FROM (
        SELECT f.id,label,true AS primary_topic FROM files f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.primary_topics) AS topic(label)
        UNION ALL
        SELECT f.id,label,false FROM files f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.secondary_topics) AS topic(label)
      ) t GROUP BY t.id,lower(t.label)
    ), candidates AS (
      SELECT p.key,min(p.label) AS label,
        (CASE WHEN p.key=$5 OR count(s.id)=0 THEN count(*) FILTER(WHERE p.primary_topic)
          ELSE count(*) END)::int AS count,count(s.id)::int AS shared
      FROM topics p LEFT JOIN topics s ON s.id=p.id AND s.key=$5 AND s.primary_topic
      WHERE p.key<>'ai' OR p.key=$5
      GROUP BY p.key
      HAVING count(s.id)>0 OR bool_or(p.primary_topic)
      ORDER BY (p.key=$5) DESC,count(s.id) DESC,count(*) DESC,p.key
      LIMIT 19
    )
    SELECT c.*,coalesce(v.samples,'[]') AS samples
    FROM candidates c
    LEFT JOIN LATERAL (
      SELECT json_agg(i.emb_vctr) AS samples
      FROM (
        SELECT p.id,jsonb_array_length(t.srch_sctn_list) AS sections
        FROM topics p JOIN doc_artcl_txt t ON t.artcl_idntfr=p.id
        WHERE p.key=c.key AND (p.primary_topic OR (c.key<>$5 AND c.shared>0)) AND t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready' AND t.idx_mdl_nm=$6
          AND jsonb_array_length(t.srch_sctn_list)>0
        ORDER BY p.id LIMIT 4
      ) f CROSS JOIN LATERAL (
        SELECT DISTINCT sn FROM unnest(ARRAY[0,(f.sections-1)/2,f.sections-1]) AS section(sn)
      ) s JOIN doc_sctn_idx i ON i.artcl_idntfr=f.id AND i.sctn_sn=s.sn
    ) v ON $6::text IS NOT NULL
    WHERE EXISTS (SELECT FROM topics WHERE key=$5 AND primary_topic)
