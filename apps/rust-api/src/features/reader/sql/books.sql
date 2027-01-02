scoped AS MATERIALIZED (
      SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.cn_ver_no AS revision,
        CASE WHEN $15::boolean THEN a.project_nm END AS project,
        CASE WHEN $24::boolean AND coalesce(a.manual_doc_type,CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json->>'type' END,
    CASE WHEN lower(a.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified')='unclassified' THEN
          CASE WHEN a.artcl_nm ~* '제안[ ]*요청서|rfp' THEN 'proposal'
               WHEN a.artcl_nm ~* '회의[ ]*록|meeting minutes' THEN 'meeting'
               ELSE 'unclassified' END
          WHEN $15::boolean THEN coalesce(a.manual_doc_type,CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json->>'type' END,
    CASE WHEN lower(a.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified') END AS document_type,
        CASE WHEN $24::boolean THEN substring(
          t.src_sctn_list->0->>'text' FROM '(?:회의일시?|일시|meeting date)[[:space:]:：]*(20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01]))'
        ) END AS meeting_date,
        os.display_name AS root
      FROM tree a JOIN object_storage os USING(storage_id) LEFT JOIN doc_artcl_txt t ON $15::boolean AND t.artcl_idntfr=a.artcl_idntfr
      WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND a.s3_objt_key IS NOT NULL AND
          (lower(a.artcl_nm) ~ '[.](pdf|epub)$' OR ($15::boolean AND lower(a.artcl_nm) ~ '[.](docx|pptx|md|txt)$'))
        AND ($16::text[] IS NULL OR coalesce(a.manual_doc_type,CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json->>'type' END,
    CASE WHEN lower(a.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified')=ANY($16))
        AND ($17::text IS NULL OR lower(a.project_nm)=lower($17)
          OR ($24 AND a.project_nm IS NULL AND strpos(lower(concat_ws(' ',a.artcl_nm,t.src_sctn_list->0->>'text')),lower($17))>0))
        AND ($23::text IS NULL OR ((CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json END)->'keywordKeys') ? $23::text OR ((CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json END)->'keywordAliases') ? $23::text)
        AND ($3::uuid IS NULL OR $3=ANY(a.ids))
        AND ($4::uuid[] IS NULL OR a.artcl_idntfr=ANY($4))
    ), named_project AS (
      SELECT project FROM scoped WHERE $24::boolean AND project IS NOT NULL
        AND strpos(lower($25::text),lower(project))>0
      ORDER BY length(project) DESC,project LIMIT 1
    ), requested_project AS (
      SELECT coalesce($17::text,(SELECT project FROM named_project)) AS name WHERE $24
    ), metadata AS MATERIALIZED (
      SELECT f.*,coalesce(f.project,(SELECT name FROM requested_project)) AS comparison_project,
        t.srch_sctn_list,t.cmp_sctn_ready,t.idx_stts_cd,t.prcs_stts_cd,t.idx_mdl_nm,
        CASE WHEN $6::text IS NOT NULL AND
          concat_ws(' ',f.name,t.cmp_src_meta->>'title') COLLATE "C" ~* $6 THEN 0
          WHEN $6::text IS NOT NULL AND CASE WHEN lower(f.name) LIKE '%.pdf' THEN
            (t.cmp_src_meta->>'outline') COLLATE "C" ~* $6
            ELSE EXISTS (SELECT FROM jsonb_array_elements_text(t.cmp_src_meta->'headings') AS s(heading)
              WHERE s.heading COLLATE "C" ~* $6)
            END THEN 1 ELSE 4 END AS metadata_rank
      FROM scoped f LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
      WHERE (SELECT name FROM requested_project) IS NULL
        OR lower(f.project)=(SELECT lower(name) FROM requested_project)
        OR (f.project IS NULL AND strpos(lower(concat_ws(' ',f.name,t.src_sctn_list->0->>'text')),
          (SELECT lower(name) FROM requested_project))>0)
    ), passage_rows AS MATERIALIZED (
      SELECT f.id,p.ordinal,p.unit,p.start_pos,
        CASE WHEN $24::boolean THEN
          (SELECT count(*)::int FROM unnest($10::text[]) AS query(term)
            WHERE strpos(lower(normalize(p.body,NFC)),query.term)>0)
          ELSE 0 END AS lexical_matches,
        CASE WHEN $22::text[] IS NOT NULL AND p.body IS NOT NULL THEN
          EXISTS (
            SELECT FROM unnest($22::text[]) AS topic(term)
            WHERE strpos(p.body,topic.term)>0
          )
        ELSE ($6::text IS NOT NULL AND p.body COLLATE "C" ~* $6)
        END AS topical
      FROM metadata f CROSS JOIN LATERAL (
        SELECT s.sctn_sn AS ordinal,s.unit,s.start_pos,s.passage->>'text' AS body
        FROM doc_cmp_sctn s WHERE f.cmp_sctn_ready AND s.artcl_idntfr=f.id
        UNION ALL
        SELECT (j.ordinality-1)::int,j.value->>'unit',j.value->>'start',j.value->>'text'
        FROM jsonb_array_elements(CASE WHEN NOT f.cmp_sctn_ready THEN f.srch_sctn_list END) WITH ORDINALITY j
      ) p
      WHERE f.prcs_stts_cd='ready' AND f.idx_stts_cd='ready' AND f.idx_mdl_nm=$9
    ), body_signals AS MATERIALIZED (
      SELECT id,count(DISTINCT (unit,start_pos))::int AS sections
      FROM passage_rows WHERE topical GROUP BY id
    ), scored_scope AS MATERIALIZED (
      SELECT f.id FROM metadata f LEFT JOIN body_signals b ON b.id=f.id
      ORDER BY CASE WHEN $24 THEN row_number() OVER (
        PARTITION BY f.document_type ORDER BY
          CASE WHEN f.document_type='meeting' THEN f.meeting_date END DESC NULLS LAST,
          f.metadata_rank,b.sections DESC NULLS LAST,f.name,f.id) ELSE 1 END,
        f.metadata_rank,b.sections DESC NULLS LAST,f.name,f.id
      LIMIT 40
    ), candidate_passages AS MATERIALIZED (
      SELECT id,ordinal,unit,start_pos,topical,lexical_matches FROM (
        SELECT p.*,row_number() OVER (PARTITION BY p.id,p.topical
          ORDER BY p.lexical_matches DESC,p.section_choice,mod(p.ordinal*997,1543),p.ordinal) AS n
        FROM (SELECT r.*,row_number() OVER (PARTITION BY r.id,r.unit,r.start_pos
          ORDER BY r.ordinal) AS section_choice
          FROM passage_rows r JOIN scored_scope f ON f.id=r.id) p
      ) ordered WHERE n<=CASE WHEN topical THEN 24 ELSE 16 END
    ), cited_text AS MATERIALIZED (
      SELECT r.*,s.passage,s.navigation,
        ($20::text IS NOT NULL AND (s.passage->>'text') COLLATE "C" ~* $20) AS question_match
      FROM candidate_passages r JOIN metadata f ON f.id=r.id AND f.cmp_sctn_ready
      JOIN doc_cmp_sctn s ON s.artcl_idntfr=r.id AND s.sctn_sn=r.ordinal
      UNION ALL
      SELECT r.*,p.value,
        ((p.value->>'text') COLLATE "C" ~* $19
          AND (p.value->>'text') COLLATE "C" !~ $21),
        ($20::text IS NOT NULL AND (p.value->>'text') COLLATE "C" ~* $20)
      FROM scored_scope f JOIN metadata t ON t.id=f.id
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN NOT t.cmp_sctn_ready THEN t.srch_sctn_list END) WITH ORDINALITY p
      JOIN candidate_passages r ON r.id=f.id AND r.ordinal=p.ordinality-1
    ), samples AS MATERIALIZED (
      SELECT id,ordinal,unit,start_pos,topical,passage,navigation FROM (
        SELECT p.*,row_number() OVER (PARTITION BY p.id
          ORDER BY (p.navigation=$18) DESC,p.lexical_matches DESC,p.question_match DESC,p.topical DESC,
            p.section_choice,mod(p.ordinal*997,1543),p.ordinal) AS n
        FROM (SELECT r.*,row_number() OVER (PARTITION BY r.id,r.unit,r.start_pos
          ORDER BY (r.navigation=$18) DESC,r.question_match DESC,r.topical DESC,r.ordinal) AS section_choice
          FROM cited_text r) p
      ) ordered WHERE n<=8
    ), scores AS MATERIALIZED (
      SELECT f.*,cosine.sim FROM samples f
      JOIN doc_sctn_idx i ON i.artcl_idntfr=f.id AND i.sctn_sn=f.ordinal
      CROSS JOIN LATERAL (SELECT sum(x::float8*($2::real[])[n])/nullif(sqrt(sum(x::float8*x))*$14::float8,0) AS sim
        FROM unnest(i.emb_vctr) WITH ORDINALITY v(x,n)) cosine
      WHERE cardinality(i.emb_vctr)=cardinality($2::real[]) AND cosine.sim IS NOT NULL
    ), thematic AS MATERIALIZED (
      SELECT id,avg(strongest) AS strength FROM (
        SELECT id,strongest,row_number() OVER(PARTITION BY id ORDER BY strongest DESC) AS position
        FROM (SELECT id,unit,start_pos,max(sim) AS strongest FROM scores GROUP BY 1,2,3) sections
        WHERE strongest>=0.42
      ) hits WHERE position<=3 GROUP BY id HAVING count(*)>=2
    ), candidates AS MATERIALIZED (
      SELECT a.id,a.name,a.revision,a.comparison_project AS project,a.document_type,a.meeting_date,a.root,matched.rank,theme.strength,coalesce(body.sections,0) AS topical_sections
      FROM metadata a LEFT JOIN thematic theme ON theme.id=a.id
      LEFT JOIN body_signals body ON body.id=a.id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN $6::text IS NULL THEN 4
        WHEN a.metadata_rank<2 THEN a.metadata_rank
        WHEN ($24 AND a.document_type IN ('proposal','meeting') AND body.sections>=1) OR body.sections>=2 OR (body.sections>=1 AND theme.strength IS NOT NULL) THEN 2
        WHEN theme.strength IS NOT NULL THEN 3 ELSE 4 END AS rank) matched
      WHERE $6::text IS NULL OR matched.rank<4 OR $4 IS NOT NULL
    ), ordered_candidates AS (
      SELECT *,row_number() OVER (ORDER BY type_position,least(rank,2),
        topical_sections DESC,strength DESC NULLS LAST,rank,name,id) AS display_order
      FROM (
        SELECT *,CASE WHEN $24 THEN
          row_number() OVER (PARTITION BY document_type ORDER BY
            CASE WHEN document_type='meeting' THEN meeting_date END DESC NULLS LAST,
            least(rank,2),topical_sections DESC,strength DESC NULLS LAST,rank,name,id)
          ELSE row_number() OVER (ORDER BY least(rank,2),topical_sections DESC,strength DESC NULLS LAST,rank,name,id)
          END AS type_position
        FROM candidates
        WHERE NOT $24 OR (document_type IN ('proposal','meeting') AND
          lower(project)=(SELECT lower(name) FROM requested_project))
      ) ranked
      WHERE NOT $24 OR type_position=1
    ), selected AS (
      SELECT * FROM ordered_candidates ORDER BY display_order LIMIT $7 OFFSET $8
    ), evidence_passages AS MATERIALIZED (
      SELECT i.*,lower(normalize(i.passage->>'text',NFC)) AS body
      FROM selected f JOIN scores i ON i.id=f.id
      WHERE ($18::boolean OR NOT i.navigation)
        AND (NOT $24 OR (i.passage->>'text') !~ '^[[:blank:]]*#[^
]+[[:space:]]*$')
        AND ($6::text IS NULL OR $4 IS NOT NULL OR f.rank<2 OR i.sim>=0.42 OR i.topical)
    ), books AS (
      SELECT f.*,t.idx_stts_cd,t.prcs_stts_cd,t.idx_mdl_nm,
        coalesce((t.cmp_src_meta->>'segments')::int,0) AS segments,
        CASE WHEN t.catalog_rev_no=f.revision THEN
          CASE WHEN (t.catalog_json->'extracts'->0->>'text') COLLATE "C" ~* $19
            THEN jsonb_set(t.catalog_json,'{extracts}','[]'::jsonb) ELSE t.catalog_json END END AS catalog,
        t.cmp_src_meta->>'author' AS author,t.cmp_src_meta->>'title' AS title,
        CASE WHEN $11::boolean THEN ARRAY(SELECT DISTINCT ON ((s->>'start')::int)
          json_build_object('label',left(coalesce(nullif(array_to_string(ARRAY(
            SELECT jsonb_array_elements_text(s->'tocPath')
          ),' › '),''),s->>'chapterTitle','구간 '||(s->>'start')),160),'segment',(ord-1)::int)
          FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY parts(s,ord)
          WHERE s->>'unit'='chapter' AND coalesce(s->>'titleSource','legacy')<>'section'
            AND coalesce(s->>'chapterTitle','') !~* '^part[0-9]+$'
          ORDER BY (s->>'start')::int,ord LIMIT 8) ELSE '{}'::json[] END AS contents,
        CASE WHEN $11::boolean THEN ARRAY(SELECT json_build_object('label',item->>'label','segment',anchor.segment,'page',item->>'page')
          FROM jsonb_array_elements(nullif(t.cmp_src_meta->'outline','null'::jsonb)) WITH ORDINALITY outline(item,ord)
          LEFT JOIN LATERAL (SELECT (n-1)::int AS segment
            FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY parts(s,n)
            WHERE s->>'unit'='page' AND s->>'start'=item->>'page' ORDER BY n LIMIT 1) anchor ON true
          ORDER BY ord LIMIT 8) ELSE '{}'::json[] END AS outline,
        ($12::boolean AND t.thmb_img IS NOT NULL) AS cover,
        ARRAY(SELECT passage FROM (
          SELECT DISTINCT ON (i.unit,i.start_pos) i.passage,
            coalesce(0.7*sim + 0.3*lex/nullif(cardinality($10::text[]),0),sim) + CASE WHEN i.topical THEN 0.10 ELSE 0 END AS rank,i.ordinal,i.navigation
          FROM evidence_passages i
          CROSS JOIN LATERAL (SELECT count(*)::float8 AS lex FROM unnest($10::text[]) term
            WHERE strpos(i.body,term)>0) keywords
          WHERE i.id=f.id
          ORDER BY i.unit,i.start_pos,(i.navigation=$18) DESC,rank DESC,i.ordinal
        ) diverse ORDER BY (navigation=$18) DESC,rank DESC,ordinal LIMIT $13) AS samples
      FROM selected f LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
    ) SELECT (SELECT count(*)::int FROM ordered_candidates) AS total, (SELECT count(*) FROM scoped)>40 AS limited,
      EXISTS(SELECT 1 FROM candidates WHERE rank<2) AS direct_metadata,
      coalesce((SELECT json_agg(books ORDER BY display_order) FROM books),'[]') AS books
