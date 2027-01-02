SELECT jsonb_build_object('name',a.artcl_nm,'revision',a.cn_ver_no,
 'status',coalesce(t.prcs_stts_cd,CASE WHEN lower(a.artcl_nm) LIKE '%.xlsx' THEN 'unindexed' ELSE 'unsupported' END),
 'reason',t.fail_rsn,'total',b.total,'firstSegment',b.first,'fileId',a.artcl_idntfr,
 'offset',$4::int,'nextOffset',CASE WHEN $4+$5::int<b.total THEN $4+$5 END,
 'segments',ARRAY(SELECT t.src_sctn_list->(b.first+i) FROM generate_series($4,least($4+$5-1,b.total-1)) i ORDER BY i))
FROM doc_artcl a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
 CROSS JOIN LATERAL (
  SELECT coalesce(min(ord)-1,0)::int AS first,count(*)::int AS total
  FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS parts(s,ord)
  WHERE $6::text IS NULL OR (s->>'unit'=$6 AND (s->>'start')::int BETWEEN $7::int AND $8::int)
 ) b
WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL
AND EXISTS (SELECT FROM object_storage o WHERE o.storage_id=a.storage_id AND o.owner_space_idntfr=$2)
AND (NOT $3 OR ai_allowed($2,$1,'read'))
