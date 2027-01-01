,
    files AS MATERIALIZED (
      SELECT f.artcl_idntfr AS id,CASE WHEN jsonb_typeof((t.catalog_json->'browseTopics'))='array' THEN (t.catalog_json->'browseTopics') ELSE
    coalesce((SELECT jsonb_agg(chosen.label) FROM (
      SELECT rule.label FROM (VALUES ('AI 신뢰·안전','ai[[:space:]]*(신뢰|안전)|trust and safety|(^|[^a-z0-9])(ai safety|ai trust)([^a-z0-9]|$)',0),('AI 마케팅','ai[[:space:]]*(마케팅|마케터)|(^|[^a-z0-9])(ai marketing|marketing with ai)([^a-z0-9]|$)',1),('AI 산업·정책','ai[[:space:]]*(패권|산업|정책|규제)|인공지능[[:space:]]*(정책|규제)|(^|[^a-z0-9])(ai policy|ai regulation|ai industry)([^a-z0-9]|$)',2),('기술 인물·기업가','(ai 리더|기술 기업가|창업가|창업자).{0,28}이야기|기술 기업가의 자서전|(^|[^a-z0-9])(tech founder biographies|technology entrepreneur biographies)([^a-z0-9]|$)',3),('AI 활용','ai[[:space:]]*시대[[:space:]]*생존[[:space:]]*전략|ai[[:space:]]*활용(법| 가이드| 입문)|(^|[^a-z0-9])(using ai at work|practical ai for work)([^a-z0-9]|$)',4),('AI 에이전트','ai 에이전트|에이전틱|(^|[^a-z0-9])(ai agents?|agentic (ai|systems?)|multiagent systems?)([^a-z0-9]|$)',5),('파이썬','파이썬|(^|[^a-z0-9])(python)([^a-z0-9]|$)',6),('AI 엔지니어링','ai[[:space:]]*엔지니어링|(^|[^a-z0-9])(ai engineering|ai engineers? handbook|spring ai|llm engineering)([^a-z0-9]|$)',7),('쿠버네티스','쿠버네티스|(^|[^a-z0-9])(kubernetes)([^a-z0-9]|$)',8),('데이터 시스템','데이터 시스템|분산 데이터|(^|[^a-z0-9])(data-intensive applications|distributed data systems?)([^a-z0-9]|$)',9),('소프트웨어 아키텍처','소프트웨어 아키텍처|(^|[^a-z0-9])(software architecture)([^a-z0-9]|$)',10),('개발 실무','개발[[:space:]]*실무|실무 소프트웨어 개발|(^|[^a-z0-9])(practical software development|professional software development)([^a-z0-9]|$)',11),('API','응용 프로그래밍 인터페이스|(^|[^a-z0-9])(api|rest apis?)([^a-z0-9]|$)',12),('정보보안','정보 보안|정보보안|사이버 보안|보안 설계|(^|[^a-z0-9])(cybersecurity|information security|application security)([^a-z0-9]|$)',13),('배포·운영','배포|운영 (매뉴얼|절차|지침)|(^|[^a-z0-9])(deployment|devops|site reliability)([^a-z0-9]|$)',14),('백업·복구','백업|재해 복구|복구 (기준|절차)|(^|[^a-z0-9])(backup|disaster recovery)([^a-z0-9]|$)',15),('문학·예술 비평','비평|평론|(^|[^a-z0-9])(literary criticism|art criticism)([^a-z0-9]|$)',16),('역사','한국사|세계사|현대사|근현대사|(한국|세계|동양|서양|일본|중국|유럽|미국)의?[[:space:]]*역사|(^|[^a-z0-9])(korean history|world history|ancient history|medieval history|modern history|history of (korea|china|japan|europe|america))([^a-z0-9]|$)',17),('교육','교육|교수법|교육과정|(^|[^a-z0-9])(education|pedagogy|curricul(um|a)|instructional design)([^a-z0-9]|$)',18),('데이터베이스','데이터베이스|(^|[^a-z0-9])(databases?|postgres(ql)?)([^a-z0-9]|$)',19),('소프트웨어 설계','소프트웨어 설계|시스템 설계|(^|[^a-z0-9])(software design|system design)([^a-z0-9]|$)',20),('데이터 분석','데이터[[:space:]]*(분석|시각화)|(^|[^a-z0-9])(data (analysis|analytics|visualization))([^a-z0-9]|$)',21),('인수시험','인수시험|인수 시험|(^|[^a-z0-9])(acceptance test(ing|s)?)([^a-z0-9]|$)',22),('AI','인공지능|생성형|(^|[^a-z0-9])(ai|llm|machine learning|deep learning)([^a-z0-9]|$)',23)) AS rule(label,pattern,priority)
      WHERE regexp_replace(lower(normalize(f.artcl_nm,NFC)), '\([^)]*\)|\[[^]]*\]', ' ', 'g') ~ rule.pattern
      ORDER BY CASE WHEN (regexp_split_to_array(regexp_replace(lower(normalize(f.artcl_nm,NFC)), '\([^)]*\)|\[[^]]*\]', ' ', 'g'), '[[:space:]]+[-–—][[:space:]]+|[:：][[:space:]]+'))[1] ~ rule.pattern THEN 0 ELSE 1 END,rule.priority
      LIMIT CASE WHEN (lower(f.artcl_nm) LIKE '%.epub'
    OR coalesce(f.manual_doc_type,t.catalog_json->>'type','')='book') THEN 1 ELSE NULL END
    ) chosen),'[]'::jsonb) END AS primary_topics,
        (CASE
    WHEN jsonb_typeof(t.catalog_json->'browseTopics')='array' THEN CASE WHEN jsonb_typeof(t.catalog_json->'topics')='array' THEN t.catalog_json->'topics' ELSE '[]'::jsonb END
    ELSE coalesce((
      WITH samples AS MATERIALIZED (
        SELECT part->>'unit' AS unit,part->>'start' AS location,
          lower(normalize(left(part->>'text',6000),NFC)) AS body
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.catalog_json->'extracts')='array'
          THEN t.catalog_json->'extracts' ELSE '[]'::jsonb END) AS excerpt(part)
        WHERE coalesce(part->>'chapterTitle','') !~* '^(목차|차례|판권|참고문헌|contents|copyright|bibliography|references)[[:space:]:]*$'
        LIMIT 3
      )
      SELECT jsonb_agg(rule.label) FROM (VALUES ('AI 신뢰·안전','ai[[:space:]]*(신뢰|안전)|ai 위험|(^|[^a-z0-9])(ai safety|ai risk management|trust and safety)([^a-z0-9]|$)'),('AI 마케팅','ai[[:space:]]*마케팅|(^|[^a-z0-9])(ai marketing|marketing with ai)([^a-z0-9]|$)'),('AI 산업·정책','ai[[:space:]]*(패권|산업|정책|규제)|인공지능[[:space:]]*규제|(^|[^a-z0-9])(ai policy|ai regulation|ai industry)([^a-z0-9]|$)'),('기술 인물·기업가','기업가의 생애|창업자의 생애|기술 기업가의 자서전|(^|[^a-z0-9])(technology entrepreneur biography|tech founder memoir)([^a-z0-9]|$)'),('AI 활용','업무에서[[:space:]]*ai 활용|일상에서[[:space:]]*ai 활용|(^|[^a-z0-9])(using ai at work|ai for office work)([^a-z0-9]|$)'),('AI 에이전트','ai 에이전트|에이전틱 ai|(^|[^a-z0-9])(ai agents?|agentic ai|multiagent systems?)([^a-z0-9]|$)'),('파이썬','파이썬[[:space:]]*(프로그래밍|기초|입문|프로젝트|언어)|(^|[^a-z0-9])(python (programming|tutorials?|language)|programming in python)([^a-z0-9]|$)'),('AI 엔지니어링','ai[[:space:]]*엔지니어링|(^|[^a-z0-9])(ai engineering|llm engineering|production llm systems?)([^a-z0-9]|$)'),('쿠버네티스','쿠버네티스[[:space:]]*(클러스터|배포|운영)|(^|[^a-z0-9])(kubernetes (clusters?|deployments?|administration))([^a-z0-9]|$)'),('데이터 시스템','분산 데이터 시스템|데이터 시스템 설계|(^|[^a-z0-9])(distributed data systems?|data-intensive applications)([^a-z0-9]|$)'),('소프트웨어 아키텍처','소프트웨어 아키텍처|아키텍처 패턴|(^|[^a-z0-9])(software architecture|architectural patterns?)([^a-z0-9]|$)'),('개발 실무','개발팀의 작업 방식|개발 실무|디버깅 절차|(^|[^a-z0-9])(software development practices|development teams|debugging techniques|code reviews?)([^a-z0-9]|$)'),('API','응용 프로그래밍 인터페이스|api[[:space:]]*(설계|문서|요청)|(^|[^a-z0-9])(api (design|requests?|endpoints?)|rest apis?)([^a-z0-9]|$)'),('정보보안','정보 보안|정보보안|사이버 보안|보안 취약점|침해 사고|(^|[^a-z0-9])(cybersecurity|information security|security vulnerabilit(y|ies))([^a-z0-9]|$)'),('배포·운영','배포 절차|운영 절차|운영 서버|(^|[^a-z0-9])(deployment pipelines?|production deployments?|devops)([^a-z0-9]|$)'),('백업·복구','백업|장애 복구|재해 복구|원본에서.{0,80}복구|(^|[^a-z0-9])(data backups?|backup (files?|plans?)|disaster recovery)([^a-z0-9]|$)'),('문학·예술 비평','문학[[:space:]]*(비평|평론)|예술[[:space:]]*(비평|평론)|(^|[^a-z0-9])(literary criticism|art criticism)([^a-z0-9]|$)'),('역사','한국사|세계사|근현대사|조선 시대|고려 시대|세계대전|역사적 변천|(^|[^a-z0-9])(korean history|world history|ancient history|medieval history|world war (i|ii|one|two))([^a-z0-9]|$)'),('교육','교육과정|교수법|학교[[:space:]]*교육|수업[[:space:]]*(설계|운영)|(^|[^a-z0-9])(pedagogy|curricul(um|a)|instructional design|classroom teaching)([^a-z0-9]|$)'),('데이터베이스','데이터베이스|(^|[^a-z0-9])(relational databases?|sql queries|database systems?|postgres(ql)?)([^a-z0-9]|$)'),('소프트웨어 설계','소프트웨어 설계|시스템 설계|(^|[^a-z0-9])(software design|design patterns?|system design)([^a-z0-9]|$)'),('데이터 분석','데이터[[:space:]]*(분석|시각화)|통계 분석|(^|[^a-z0-9])(data (analysis|analytics|visualization)|statistical analysis)([^a-z0-9]|$)'),('인수시험','인수시험|인수 시험|(^|[^a-z0-9])(acceptance test(ing|s)?)([^a-z0-9]|$)')) AS rule(label,pattern)
      WHERE (CASE WHEN jsonb_typeof(t.catalog_json->'topics')='array' THEN t.catalog_json->'topics' ELSE '[]'::jsonb END) ? rule.label
        AND (SELECT count(DISTINCT (s.unit,s.location)) FROM samples s
          WHERE s.location IS NOT NULL AND s.body ~ rule.pattern)>=2
    ),'[]'::jsonb) END) AS secondary_topics
      FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE f.s3_objt_key IS NOT NULL AND t.catalog_rev_no=f.cn_ver_no
        AND ($4::uuid IS NULL OR $4=ANY(f.ids))
    ), topics AS MATERIALIZED (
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
