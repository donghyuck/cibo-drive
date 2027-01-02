, eligible AS MATERIALIZED (
 SELECT f.*,t.srch_sctn_list,t.cmp_sctn_ready,s.display_name AS root
 FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr) JOIN object_storage s USING(storage_id)
 WHERE f.s3_objt_key IS NOT NULL AND t.idx_stts_cd='ready' AND t.prcs_stts_cd='ready' AND t.idx_mdl_nm=$4
 AND ($18::uuid[] IS NULL OR f.artcl_idntfr=ANY($18))
 AND ($17::uuid IS NULL OR EXISTS (SELECT FROM team_item_label tl JOIN drive_label dl ON dl.id=tl.label_id AND dl.space_id=tl.space_id
     WHERE tl.space_id=$1 AND tl.label_id=$17 AND (tl.item_id=f.artcl_idntfr OR (dl.inherit AND tl.item_id=ANY(f.ids)))))
 AND ($5::uuid IS NULL OR f.artcl_idntfr=$5) AND ($6::uuid IS NULL OR $6=ANY(f.ids))
 AND ($7::text IS NULL OR (t.catalog_rev_no=f.cn_ver_no AND
   ((t.catalog_json->'keywordKeys') ? $7 OR (t.catalog_json->'keywordAliases') ? $7)))
 AND ($8::text IS NULL OR coalesce(f.manual_doc_type,CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json->>'type' END,
    CASE WHEN lower(f.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified')=$8)
 AND ($9::text IS NULL OR lower(f.artcl_nm) LIKE '%.'||$9)
 AND CASE WHEN $3 THEN EXISTS(SELECT FROM mcp_acs_tkn g WHERE g.tkn_sha256=$10 AND g.acnt_idntfr=$2
   AND g.doc_space_idntfr=$1 AND g.expry_dt>now() AND g.pkce_challenge IS NULL)
 ELSE EXISTS(SELECT FROM lgn_ssn l WHERE l.ssn_tkn_sha256=$10 AND l.acnt_idntfr=$2 AND l.active_space_idntfr=$1 AND l.expry_dt>now()) END
), scored AS (
 SELECT f.artcl_idntfr,f.artcl_nm,f.path,f.cn_ver_no,f.reg_dt,f.storage_id,f.root,p.passage,p.sctn_sn,
 (SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0)
  FROM unnest(i.emb_vctr,$11::real[]) v(x,y)) AS score,
 (SELECT count(*)::float8 FROM unnest($12::text[]) w WHERE strpos(lower(normalize(p.passage->>'text',NFC)),w)>0) AS matches
 FROM eligible f CROSS JOIN LATERAL (
   SELECT s.sctn_sn,s.passage FROM doc_cmp_sctn s WHERE f.cmp_sctn_ready AND s.artcl_idntfr=f.artcl_idntfr
   UNION ALL
   SELECT (j.ordinality-1)::int,j.value FROM jsonb_array_elements(CASE WHEN NOT f.cmp_sctn_ready THEN f.srch_sctn_list END) WITH ORDINALITY j
 ) p JOIN doc_sctn_idx i ON i.artcl_idntfr=f.artcl_idntfr AND i.sctn_sn=p.sctn_sn
 WHERE cardinality(i.emb_vctr)=cardinality($11) AND ($13::text IS NULL OR
 (p.passage->>'unit'=$13 AND (p.passage->>'start')::int BETWEEN $14::int AND $15::int))
), ranked AS (
 SELECT *,coalesce(0.7*score+0.3*matches/nullif(cardinality($12),0),score) AS rank
 FROM scored WHERE score>0 OR (score IS NOT NULL AND matches>0)
)
SELECT passage || jsonb_build_object('fileId',artcl_idntfr,'name',artcl_nm,'path',path,'score',score,'rankScore',rank,
 'revision',cn_ver_no,'storageId',storage_id,'registeredAt',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'root',root)
FROM ranked ORDER BY rank DESC,score DESC,artcl_idntfr,sctn_sn LIMIT $16
