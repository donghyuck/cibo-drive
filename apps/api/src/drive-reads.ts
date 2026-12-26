import {currentTitles, discoveryKey, titleKeySql} from './title-match.js';
import type pg from 'pg';
import { catalogType, currentCatalog, matchesKeyword } from './document-catalog.js';
import { browseTopicsSql, relationTopicsSql } from './catalog-topics.js';
import { HttpError, transaction } from './drive-db.js';
import { storageOwnedBy } from './object-storage.js';
function buildTree(ai:boolean) {
  const visible=ai?"AND NOT EXISTS(SELECT FROM ai_folder_policy p WHERE p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='blocked')":"";
  return `WITH RECURSIVE tree AS (
 SELECT a.*, ARRAY[a.artcl_nm] AS path, ARRAY[a.artcl_idntfr] AS ids FROM doc_artcl a
 WHERE a.doc_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
   AND ${storageOwnedBy('a.storage_id', '$1')} ${visible}
 UNION ALL
 SELECT a.*,t.path||a.artcl_nm,t.ids||a.artcl_idntfr FROM tree t
 JOIN doc_artcl a ON a.up_artcl_idntfr=t.artcl_idntfr
 WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL
   AND ${storageOwnedBy('a.storage_id', '$1')} ${visible}
)`;
}
export const tree=buildTree(false);
export const aiTree=buildTree(true);

export async function listAiFolder(db:pg.Pool,space:number,id:string|undefined,limit:number,offset:number) {
  const {rows:[current]}=await db.query(aiTree+`
    SELECT artcl_idntfr AS id,artcl_nm AS name,up_artcl_idntfr AS parent_id FROM tree
    WHERE s3_objt_key IS NULL AND (CASE WHEN $2::uuid IS NULL THEN up_artcl_idntfr IS NULL ELSE artcl_idntfr=$2 END)
    ORDER BY storage_id,artcl_idntfr LIMIT 1`,[space,id??null]);
  if(!current)throw new HttpError(404,'폴더를 찾을 수 없습니다.');
  const {rows:entries}=await db.query(aiTree+`, counts AS (
    SELECT ids[array_position(ids,$2::uuid)+1] AS child,count(*)::int AS file_count
    FROM tree WHERE s3_objt_key IS NOT NULL AND $2=ANY(ids) GROUP BY child)
    SELECT ${fields}, CASE WHEN s3_objt_key IS NULL THEN coalesce(file_count,0) END AS file_count FROM tree
    LEFT JOIN counts ON child=artcl_idntfr WHERE up_artcl_idntfr=$2
    ORDER BY folder DESC,artcl_nm,artcl_idntfr LIMIT $3 OFFSET $4`,[space,current.id,limit,offset]);
  return {current,entries};
}
const fields =
  'artcl_idntfr AS id, artcl_nm AS name, s3_objt_key IS NULL AS folder,file_sz::float8 AS size,reg_dt AS registered_at';

export const indexState = (model: '$2'|'$3'|'$5'|'$7') => `CASE
  WHEN t.prcs_stts_cd='failed' THEN 'extraction_failed'
  WHEN t.prcs_stts_cd='empty' THEN 'empty'
  WHEN t.prcs_stts_cd IS NULL THEN 'missing'
  WHEN t.prcs_stts_cd='processing' THEN 'extracting'
  WHEN t.srch_sctn_list IS NULL THEN 'splitting'
  WHEN t.idx_stts_cd='failed' THEN 'failed'
  WHEN ${model}::text IS NULL THEN 'disabled'
  WHEN t.idx_stts_cd='ready' AND t.idx_mdl_nm=${model} THEN 'ready'
  WHEN t.idx_mdl_nm IS NOT NULL AND t.idx_mdl_nm<>${model} THEN 'model_changed'
  ELSE 'pending' END`;

export async function fileInfo(db: pg.Pool, space: number, id: string, model?: string) {
  const {rows:[info]} = await db.query(tree+`
    SELECT f.artcl_nm AS name,f.file_sz::float8 AS size,f.reg_dt AS registered_at,
      f.path[1:cardinality(f.path)-1] AS location,${indexState('$3')} AS knowledge_state
    FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
    WHERE f.artcl_idntfr=$2 AND f.s3_objt_key IS NOT NULL`,[space,id,model??null]);
  if (!info) throw new HttpError(404,'파일을 찾을 수 없습니다.');
  return info;
}

export async function recentFileStates(db: pg.Pool, space: number, ids: string[]) {
  const {rows} = await db.query(tree+`
    SELECT requested.id,
      CASE WHEN f.artcl_idntfr IS NOT NULL THEN 'available'
           WHEN deleted.artcl_idntfr IS NOT NULL THEN 'deleted'
           ELSE 'unavailable' END AS status,
      f.artcl_nm AS name,f.file_sz::float8 AS size,f.reg_dt AS registered_at,
      f.up_artcl_idntfr AS parent_id,f.path[1:cardinality(f.path)-1] AS location,
      f.ids[1:cardinality(f.ids)-1] AS ancestor_ids,t.thmb_img IS NOT NULL AS "hasThumbnail"
    FROM unnest($2::uuid[]) AS requested(id)
    LEFT JOIN tree f ON f.artcl_idntfr=requested.id AND f.s3_objt_key IS NOT NULL
    LEFT JOIN doc_artcl deleted ON deleted.artcl_idntfr=requested.id
      AND deleted.doc_space_idntfr=$1 AND deleted.s3_objt_key IS NOT NULL
      AND deleted.del_grp_idntfr IS NOT NULL AND ${storageOwnedBy('deleted.storage_id','$1')}
    LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.artcl_idntfr`,[space,ids]);
  return rows.map(row=>row.status==='available'?row:{id:row.id,status:row.status});
}

export async function folder(db: pg.Pool | pg.PoolClient, id: unknown, space: number, includeStorage = false) {
  const { rows } = await db.query(
    `SELECT artcl_idntfr AS id,artcl_nm AS name,up_artcl_idntfr AS parent_id${includeStorage ? ",storage_id" : ""} FROM doc_artcl WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND s3_objt_key IS NULL
      AND (CASE WHEN $2::uuid IS NULL THEN up_artcl_idntfr IS NULL ELSE artcl_idntfr=$2 END)
      AND ${storageOwnedBy('doc_artcl.storage_id', '$1')}
      ORDER BY storage_id,artcl_idntfr LIMIT 1`,
    [space, id ?? null],
  );
  if (!rows.length) throw new HttpError(404, '폴더를 찾을 수 없습니다.');
  return rows[0];
}

function cardFields(row: 'doc_artcl'|'tree',model: '$5'|'$7') {
  return `,(SELECT count(*)::integer FROM document_note d WHERE d.file_id=${row}.artcl_idntfr) AS note_count,
    (SELECT jsonb_build_object('image',t.thmb_img IS NOT NULL,'excerpt',t.thmb_cn,'pending',NOT t.thmb_prcs_yn)
    FROM doc_artcl_txt t WHERE t.artcl_idntfr=${row}.artcl_idntfr) AS thumbnail,
    CASE WHEN s3_objt_key IS NOT NULL THEN coalesce(manual_doc_type,
      (SELECT ${catalogType(row)} FROM doc_artcl_txt t WHERE t.artcl_idntfr=${row}.artcl_idntfr),
      'unclassified') END AS document_type, project_nm AS project,
    CASE WHEN s3_objt_key IS NOT NULL THEN coalesce(
      (SELECT ${indexState(model)} FROM doc_artcl_txt t WHERE t.artcl_idntfr=${row}.artcl_idntfr), 'missing')
    END AS knowledge_state,
    (SELECT coalesce((${currentCatalog(row)})->'keywords','[]'::jsonb) FROM doc_artcl_txt t WHERE t.artcl_idntfr=${row}.artcl_idntfr) AS keywords`;
}

export async function bibliographyCandidates(db: pg.Pool, space: number, format: 'epub' | 'pdf', limit: number) {
  const {rows} = await db.query<{id:string;name:string;revision:number;location:string[]}>(tree + `
    SELECT f.artcl_idntfr AS id, f.artcl_nm AS name, f.cn_ver_no AS revision,
      f.path[1:cardinality(f.path)-1] AS location
    FROM tree f
    JOIN doc_artcl_txt t USING(artcl_idntfr)
    WHERE f.s3_objt_key IS NOT NULL AND lower(right(f.artcl_nm, length($2) + 1)) = '.' || $2
      AND t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0
      AND NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL
      AND (t.catalog_rev_no IS DISTINCT FROM f.cn_ver_no
        OR NOT coalesce(t.catalog_json ? 'bibliography',false))
    ORDER BY f.reg_dt,f.artcl_idntfr LIMIT $3`,[space,format,limit]);
  return rows;
}

export async function requestCatalogRefresh(db: pg.Pool, space: number, ids: string[]) {
  return transaction(db,async client=>{
    const {rows} = await client.query<{id:string;ready:boolean}>(tree+`, selected AS MATERIALIZED (
        SELECT artcl_idntfr FROM tree
        WHERE s3_objt_key IS NOT NULL AND artcl_idntfr=ANY($2::uuid[])
        ORDER BY artcl_idntfr
      )
      SELECT a.artcl_idntfr AS id,coalesce(t.ready,false) AS ready
      FROM selected a
      LEFT JOIN LATERAL (
        SELECT x.prcs_stts_cd='ready' AND jsonb_array_length(x.src_sctn_list)>0 AS ready
        FROM doc_artcl_txt x WHERE x.artcl_idntfr=a.artcl_idntfr FOR UPDATE
      ) t ON true
      ORDER BY a.artcl_idntfr`,[space,ids]);
    if (rows.length!==ids.length) throw new HttpError(404,'선택한 문서를 찾을 수 없습니다.');
    const queued=rows.filter(row=>row.ready).map(row=>row.id);
    if (queued.length) await client.query('UPDATE doc_artcl_txt SET catalog_req_yn=true,catalog_fail_rsn=NULL WHERE artcl_idntfr=ANY($1::uuid[])',[queued]);
    return {queued,unavailable:rows.filter(row=>!row.ready).map(row=>row.id)};
  });
}

export async function catalogRefreshStatus(db: pg.Pool, space: number, ids: string[]) {
  const {rows:[status]} = await db.query(tree+`
    SELECT count(*) FILTER (WHERE t.catalog_req_yn)::int AS pending,
      count(*) FILTER (WHERE t.catalog_fail_rsn IS NOT NULL)::int AS failed,
      count(*) FILTER (WHERE NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL
        AND t.catalog_rev_no=a.cn_ver_no)::int AS completed
    FROM tree a JOIN doc_artcl_txt t USING(artcl_idntfr)
    WHERE a.s3_objt_key IS NOT NULL AND a.artcl_idntfr=ANY($2::uuid[])`,[space,ids]);
  return {...status,unavailable:ids.length-status.pending-status.failed-status.completed};
}

async function addFolderCounts(db: pg.Pool, space: number, entries: {id:string;folder:boolean;file_count?:number}[]) {
  const folders = entries.filter((item) => item.folder);
  if (!folders.length) return;
  const { rows } = await db.query(
    `WITH RECURSIVE contents(bucket,id,is_file) AS (
    SELECT a.up_artcl_idntfr,a.artcl_idntfr,a.s3_objt_key IS NOT NULL FROM doc_artcl a
    WHERE a.up_artcl_idntfr=ANY($1::uuid[]) AND a.doc_space_idntfr=$2 AND a.del_grp_idntfr IS NULL
      AND ${storageOwnedBy('a.storage_id', '$2')}
    UNION ALL SELECT c.bucket,a.artcl_idntfr,a.s3_objt_key IS NOT NULL FROM contents c
    JOIN doc_artcl a ON a.up_artcl_idntfr=c.id WHERE NOT c.is_file AND a.doc_space_idntfr=$2 AND a.del_grp_idntfr IS NULL
      AND ${storageOwnedBy('a.storage_id', '$2')})
    SELECT bucket,count(*)::int AS files FROM contents WHERE is_file GROUP BY bucket`,
    [folders.map((item) => item.id), space],
  );
  const counts = new Map(rows.map((row) => [row.bucket, row.files]));
  for (const item of folders) item.file_count = counts.get(item.id) ?? 0;
}

export async function listFolder(
  db: pg.Pool,
  space: number,
  id?: unknown,
  limit: number | null = null,
  offset = 0,
  cards = false,
  model?: string,
) {
  const current = await folder(db, id, space);
  const { rows: entries } = await db.query(
    `SELECT ${fields} ${cards ? cardFields('doc_artcl','$5') : ''} FROM doc_artcl
     WHERE up_artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL
       AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}
     ORDER BY folder DESC,artcl_nm,artcl_idntfr LIMIT $3 OFFSET $4`,
    cards ? [current.id,space,limit,offset,model??null] : [current.id,space,limit,offset],
  );
  await addFolderCounts(db,space,entries);
  for (const row of entries) if (row.note_count===0) delete row.note_count;
  return { current, entries };
}
export function noteMatch(note: string, parameter: string) {
  return `NOT EXISTS (SELECT 1 FROM regexp_split_to_table(lower(normalize(trim(${parameter}),NFC)), '[[:space:]]+') AS query(term)
    WHERE strpos(lower(normalize(${note}.title || ' ' || ${note}.body,NFC)),query.term)=0)`;
}

export async function searchFiles(
  db: pg.Pool,
  space: number,
  q: string,
  limit: number | null = null,
  offset = 0,
  folderId?: string,
  cards?: { model?:string; includeFolders?:boolean; topicsOnly?:boolean },
  keyword?: string,
  related?: string,
  ai=false,
) {
  if (folderId && !ai) await folder(db, folderId, space);
  const query = q.normalize('NFC');
  const keywordParam = cards ? '$8' : '$7';
  const keywordFilter = cards?.topicsOnly ? `t.catalog_rev_no=tree.cn_ver_no AND EXISTS (
    SELECT FROM jsonb_array_elements_text(${browseTopicsSql('tree')}) AS topic(label)
    WHERE lower(topic.label)=${keywordParam}::text)
    ${related ? `AND EXISTS (SELECT FROM jsonb_array_elements_text(${relationTopicsSql('tree')}) AS topic(label)
      WHERE lower(topic.label)=$9::text)` : ''}` : matchesKeyword('tree',keywordParam);
  const compact = /[가-힣]/u.test(query) ? query.replace(/\s+/gu, '') : null;
  const ancestry = cards?.includeFolders ? ',ids[1:cardinality(ids)-1] AS ancestor_ids' : '';
  const keyParam='$'+(7+Number(!!cards)+Number(!!keyword)+Number(!!related));
  const key=query && !cards?.topicsOnly ? discoveryKey(query) : null;
  const aliasJoin = query ? `LEFT JOIN LATERAL (
      SELECT title AS matched_title_alias FROM (${currentTitles('tree')}) current_titles
      WHERE strpos(lower(normalize(title,NFC)),lower($2))>0 OR
          ($6::text IS NOT NULL AND strpos(regexp_replace(lower(normalize(title,NFC)),'[[:space:]]+','','g'),lower($6))>0)
          ${key ? `OR strpos(${titleKeySql('title')},${keyParam})>0` : ''}
      ORDER BY lower(title)=lower($2) DESC,title LIMIT 1
    ) aliases ON true` : '';
  const includeNotes = !!query && !cards?.topicsOnly;
  const noteJoin = includeNotes ? `LEFT JOIN LATERAL (
      SELECT jsonb_build_object('id',d.id,'title',d.title,'snippet',
        substr(d.body,greatest(1,strpos(lower(d.body),split_part(lower($2),' ',1))-48),240)) AS note_match
      FROM document_note d WHERE d.file_id=tree.artcl_idntfr AND ${noteMatch('d','$2')}
      ORDER BY d.updated_at DESC,d.id LIMIT 1
    ) notes ON true` : '';
  const fileCondition = cards?.includeFolders && !keyword ? 'true' : 's3_objt_key IS NOT NULL';
  const { rows } = await db.query(
    (ai?aiTree:tree) +
      ` SELECT ${fields},path[1:cardinality(path)-1] AS location,
    ${ai ? 'cn_ver_no AS revision,storage_id AS "storageId",' : ''}
    (SELECT max(rcd_dt) FROM chg_hstry WHERE trgt_idntfr=artcl_idntfr) AS modified_at ${cards ? ',up_artcl_idntfr AS parent_id'+cardFields('tree','$7') : ''}${ancestry} ${query ? ",matched_title_alias" : ""}${includeNotes ? ",note_match" : ""} FROM tree
    CROSS JOIN LATERAL (SELECT lower(normalize(artcl_nm, NFC)) AS filename) n
    ${aliasJoin}
    ${noteJoin}
    WHERE ${fileCondition} AND ($5::uuid IS NULL OR ($5=ANY(ids) AND artcl_idntfr<>$5)) AND up_artcl_idntfr IS NOT NULL
      ${keyword? `AND EXISTS (SELECT FROM doc_artcl_txt t WHERE t.artcl_idntfr=tree.artcl_idntfr AND ${keywordFilter})` : ''}
      AND ($2='' ${query ? 'OR matched_title_alias IS NOT NULL' : ''} OR strpos(n.filename,lower($2))>0
           ${key ? `OR strpos(${titleKeySql('n.filename')},${keyParam})>0` : ''} ${includeNotes ? 'OR note_match IS NOT NULL' : ''} OR
           ($6::text IS NOT NULL AND strpos(regexp_replace(n.filename,'[[:space:]]+','','g'),lower($6))>0))
    ORDER BY CASE WHEN n.filename=lower($2) THEN 0
                  WHEN regexp_replace(n.filename,'[.][^.]+$','')=lower($2) THEN 1
                  WHEN strpos(n.filename,lower($2))>0 THEN 2
                  ${query ? 'WHEN lower(matched_title_alias)=lower($2) THEN 3 WHEN matched_title_alias IS NOT NULL THEN 4' : ''}
                  ELSE 5 END,
             path, artcl_idntfr LIMIT $3 OFFSET $4`,
    [space, query, limit, offset, folderId ?? null, compact, ...(cards?[cards.model??null]:[]), ...(keyword?[keyword]:[]), ...(related?[related]:[]), ...(key?[key]:[])],
  );
  if (cards?.includeFolders) await addFolderCounts(db,space,rows);
  for (const row of rows) {
    if (row.note_match===null) delete row.note_match;
    if (row.note_count===0) delete row.note_count;
  }
  return rows;
}
export async function keywordCounts(db: pg.Pool, space: number, folderId?: string, topicsOnly = false) {
  if (folderId) await folder(db, folderId, space);
  const keys = topicsOnly ? browseTopicsSql('f') : "t.catalog_json->'keywordKeys'";
  const key = topicsOnly ? 'lower(term.key)' : 'term.key';
  const label = topicsOnly ? 'min(term.key)' : "coalesce(min((t.catalog_json->'keywords')->>(term.position::int - 1)),term.key)";
  const {rows} = await db.query<{key:string;label:string;count:number}>(tree+`
    SELECT ${key} AS key, ${label} AS label,
      count(DISTINCT f.artcl_idntfr)::int AS count
    FROM tree f JOIN doc_artcl_txt t USING (artcl_idntfr)
    CROSS JOIN LATERAL jsonb_array_elements_text(${keys})
      WITH ORDINALITY AS term(key,position)
    WHERE f.s3_objt_key IS NOT NULL AND t.catalog_rev_no=f.cn_ver_no
      AND ($2::uuid IS NULL OR $2=ANY(f.ids))
    GROUP BY ${key} ORDER BY count DESC,${key} LIMIT 20`,[space,folderId??null]);
  return rows;
}

export async function readText(
  db: pg.Pool,
  space: number,
  id: string,
  offset: number,
  limit = 10,
  range?: import('./evidence-search.js').SourceRange,
  ai=false,
) {
  // Extraction emits ordered, contiguous groups for each page or chapter.
  const bounds = range
    ? `CROSS JOIN LATERAL (
    SELECT coalesce(min(ord)-1,0)::int AS first, count(*)::int AS total
    FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS parts(s,ord)
    WHERE s->>'unit'=$5 AND (s->>'start')::int BETWEEN $6 AND $7) b`
    : '';
  const total = range
    ? 'b.total'
    : 'coalesce(jsonb_array_length(t.src_sctn_list),0)';
  const first = range ? 'b.first' : '0';
  const {
    rows: [row],
  } = await db.query(
    `SELECT a.artcl_nm AS name,a.cn_ver_no AS revision,coalesce(t.prcs_stts_cd,CASE WHEN lower(a.artcl_nm) LIKE '%.xlsx' THEN 'unindexed' ELSE 'unsupported' END) AS status,t.fail_rsn AS reason,
      ${total} AS total, ${first} AS "firstSegment",
      ARRAY(SELECT t.src_sctn_list->(${first}+i) FROM generate_series($3::int,least($3::int+$4::int-1,${total}-1)) i ORDER BY i) AS segments
      FROM doc_artcl a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) ${bounds} WHERE a.artcl_idntfr=$1
      AND a.doc_space_idntfr=$2 AND a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL
      AND ${storageOwnedBy('a.storage_id', '$2')} ${ai?"AND ai_allowed($2,$1,'read')":''}`,
    [
      id,
      space,
      offset,
      limit,
      ...(range ? [range.unit, range.start, range.end] : []),
    ],
  );
  if (!row) throw new HttpError(404, '파일을 찾을 수 없습니다.');
  return {
    ...row,
    fileId: id,
    offset,
    nextOffset: offset + limit < row.total ? offset + limit : null,
  };
}

export async function bookContents(db: pg.Pool, space: number, id: string, ai=false) {
  const {
    rows: [book],
  } = await db.query(
    `SELECT a.cn_ver_no AS revision,t.prcs_stts_cd AS status,t.fail_rsn AS reason,
    ARRAY(SELECT jsonb_build_object('number',n,'title',title,'href',href,'offset',first,'count',cnt,'titleSource',title_source,'tocPath',toc)
      FROM (SELECT (s->>'start')::int n,s->>'chapterTitle' title,s->>'href' href,s->>'titleSource' title_source,s->'tocPath' toc,min(ord)-1 first,count(*) cnt
        FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS sections(s,ord)
        WHERE s->>'unit'='chapter' GROUP BY 1,2,3,4,5) chapters ORDER BY n) AS chapters
    FROM doc_artcl a JOIN doc_artcl_txt t USING(artcl_idntfr)
    WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND a.del_grp_idntfr IS NULL AND lower(a.artcl_nm) LIKE '%.epub'
      AND ${storageOwnedBy('a.storage_id', '$2')} ${ai?"AND ai_allowed($2,$1,'read')":''}`,
    [id, space],
  );
  if (!book) throw new HttpError(404, '책을 찾을 수 없습니다.');
  const seen = new Map<string, number>();
  for (const ch of book.chapters) seen.set(ch.title, (seen.get(ch.title) ?? 0) + 1);
  for (const ch of book.chapters) {
    if (!ch.titleSource) {
      if (!ch.title || (seen.get(ch.title) ?? 0) > 1) {
        ch.title = '구간 ' + ch.number;
        ch.titleSource = 'section';
      } else ch.titleSource = 'legacy';
    }
  }
  return book;
}
