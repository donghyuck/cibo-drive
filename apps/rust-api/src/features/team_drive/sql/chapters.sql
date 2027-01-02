SELECT jsonb_build_object('revision',a.cn_ver_no,'status',t.prcs_stts_cd,'reason',t.fail_rsn,
 'chapters',ARRAY(
   WITH grouped AS (
    SELECT (s->>'start')::int n,s->>'chapterTitle' title,s->>'href' href,
           s->>'titleSource' src,s->'tocPath' toc,min(ord)-1 first,count(*) cnt
    FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS sections(s,ord)
    WHERE s->>'unit'='chapter' GROUP BY 1,2,3,4,5
   ), named AS (
    SELECT *,coalesce(title,'')='' OR count(*) OVER (PARTITION BY title)>1 AS fallback FROM grouped
   )
   SELECT jsonb_build_object('number',n,'href',href,'offset',first,'count',cnt,'tocPath',toc,
     'title',CASE WHEN coalesce(src,'')='' AND fallback THEN '구간 '||n ELSE title END,
     'titleSource',coalesce(nullif(src,''),CASE WHEN fallback THEN 'section' ELSE 'legacy' END))
   FROM named ORDER BY n
 ))
FROM tree a JOIN doc_artcl_txt t USING(artcl_idntfr)
WHERE a.artcl_idntfr=$4 AND lower(a.artcl_nm) LIKE '%.epub'
