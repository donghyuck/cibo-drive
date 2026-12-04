import type pg from 'pg';
import { browseTopicsSql, relationTopicsSql } from './catalog-topics.js';
import { folder, tree } from './drive-reads.js';

type Topic = {key: string; label: string; count: number; shared: number; samples: number[][]};

function centroid(samples: number[][]) {
  const sum = new Array<number>(samples[0]?.length ?? 0).fill(0);
  for (const sample of samples) {
    if (sample.length!==sum.length) continue;
    const magnitude = Math.hypot(...sample);
    if (!magnitude || !Number.isFinite(magnitude)) continue;
    for (let i=0;i<sum.length;i++) sum[i] += sample[i]/magnitude;
  }
  const magnitude = Math.hypot(...sum);
  return magnitude ? sum.map(value=>value/magnitude) : [];
}

export function rankTopicRelations(center: Topic, topics: Topic[]) {
  const vector = centroid(center.samples);
  const ranked = topics.map(({key,label,count,shared,samples})=>{
    const union = center.count+count-shared;
    const co = union>0 ? shared/union : 0;
    const candidate = centroid(samples);
    const semantic = vector.length && vector.length===candidate.length
      ? Math.min(1,Math.max(0,vector.reduce((sum,value,i)=>sum+value*candidate[i],0)))
      : 0;
    return {key,label,count,shared,co,semantic,weight:.7*co+.3*semantic};
  }).filter(item=>item.shared>0 || item.semantic>=.75)
    .sort((a,b)=>b.weight-a.weight || b.shared-a.shared || a.key.localeCompare(b.key));
  let semanticOnly = 0;
  return ranked.filter(item=>item.shared>0 || semanticOnly++<2).slice(0,6);
}

export async function topicRelations(db: pg.Pool, space: number, selected: string, folderId?: string, model?: string) {
  if (folderId) await folder(db,folderId,space);
  // Probe 18 candidates and at most four files × three indexed sections per topic.
  const {rows} = await db.query<Topic>(tree+`,
    files AS MATERIALIZED (
      SELECT f.artcl_idntfr AS id,${browseTopicsSql('f')} AS primary_topics,
        ${relationTopicsSql('f','t',false)} AS secondary_topics
      FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE f.s3_objt_key IS NOT NULL AND t.catalog_rev_no=f.cn_ver_no
        AND ($2::uuid IS NULL OR $2=ANY(f.ids))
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
        (CASE WHEN p.key=$3 OR count(s.id)=0 THEN count(*) FILTER(WHERE p.primary_topic)
          ELSE count(*) END)::int AS count,count(s.id)::int AS shared
      FROM topics p LEFT JOIN topics s ON s.id=p.id AND s.key=$3 AND s.primary_topic
      WHERE p.key<>'ai' OR p.key=$3
      GROUP BY p.key
      HAVING count(s.id)>0 OR bool_or(p.primary_topic)
      ORDER BY (p.key=$3) DESC,count(s.id) DESC,count(*) DESC,p.key
      LIMIT 19
    )
    SELECT c.*,coalesce(v.samples,'[]') AS samples
    FROM candidates c
    LEFT JOIN LATERAL (
      SELECT json_agg(i.emb_vctr) AS samples
      FROM (
        SELECT p.id,jsonb_array_length(t.srch_sctn_list) AS sections
        FROM topics p JOIN doc_artcl_txt t ON t.artcl_idntfr=p.id
        WHERE p.key=c.key AND (p.primary_topic OR (c.key<>$3 AND c.shared>0)) AND t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready' AND t.idx_mdl_nm=$4
          AND jsonb_array_length(t.srch_sctn_list)>0
        ORDER BY p.id LIMIT 4
      ) f CROSS JOIN LATERAL (
        SELECT DISTINCT sn FROM unnest(ARRAY[0,(f.sections-1)/2,f.sections-1]) AS section(sn)
      ) s JOIN doc_sctn_idx i ON i.artcl_idntfr=f.id AND i.sctn_sn=s.sn
    ) v ON $4::text IS NOT NULL
    WHERE EXISTS (SELECT FROM topics WHERE key=$3 AND primary_topic)`,[space,folderId??null,selected,model??null]);
  const center=rows.find(topic=>topic.key===selected);
  return center ? {center:{key:center.key,label:center.label,count:center.count},
    related:rankTopicRelations(center,rows.filter(topic=>topic.key!==selected))}
    : {center:null,related:[]};
}
