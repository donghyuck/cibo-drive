import {officeDetails,officeIntent} from './office-evidence.js';
import {
  catalogType,
  typesForFilter,
  matchesKeyword,
  type DocumentFilters,
} from './document-catalog.js';
import { explanationConcept } from './chapter-concepts.js';
import { epubSourceLabel } from './passages.js';
import type pg from 'pg';
import type { EmbeddingProvider } from './embeddings.js';
import { aiTree, tree } from './drive-reads.js';
import { HttpError, transaction } from './drive-db.js';
import { timed } from './mcp-timing.js';
import { isRootScopedRequest } from './root-access.js';
import { questionEmbedding } from './question-embedding.js';

export const tokenAccess = (
  parameter: '$1' | '$2' | '$3' | '$4' | '$5',
) => `SELECT t.service_scopes,t.tkn_nm LIKE 'ChatGPT · Web 0.2.7 · %' AS web_catalog,t.oauth_clnt_id='cibo-chatgpt' AS chat_client,t.original_read_yn AS originals,(t.wrt_aprv_yn AND m.team_role_cd IN ('admin','editor')) AS writable,t.edit_aprv_yn AS editable,t.trash_aprv_yn AS trashable,(t.oauth_clnt_id='cibo-chatgpt' AND t.frst_inq_dt IS NULL) AS first_chat_read,a.acnt_stts_cd AS status,t.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.root_acl_enabled
      FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
      WHERE t.tkn_sha256=${parameter} AND t.expry_dt>now() AND t.pkce_challenge IS NULL`;

// Personal credentials never participate in team document authorization.
export const personalTokenAccess = (parameter: '$1') => `SELECT a.acnt_stts_cd AS status,a.acnt_idntfr AS member,t.doc_space_idntfr AS space
  FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
  WHERE t.tkn_sha256=${parameter} AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.doc_space_idntfr IS NULL`;

export const sessionAccess = `SELECT a.acnt_stts_cd AS status,m.doc_space_idntfr AS space,m.acnt_idntfr AS member,m.team_role_cd AS role
  FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
  JOIN doc_space_acs_authrt m ON m.acnt_idntfr=s.acnt_idntfr AND m.doc_space_idntfr=s.active_space_idntfr
  WHERE s.ssn_tkn_sha256=$5 AND s.expry_dt>now()`;

export type SourceRange = {
  unit: 'page' | 'chapter';
  start: number;
  end: number;
};

export function previewLink(
  origin: string,
  fileId: string,
  segment: number,
  offset = 0,
  length = 0,
  revision = 0,
  reader = false,
) {
  const url = new URL('/', origin);
  url.search = new URLSearchParams({
    file: fileId,
    segment: String(segment),
    offset: String(offset),
    length: String(length),
  }).toString();
  if (revision || reader) url.searchParams.set('revision', String(revision));
  if (reader) url.searchParams.set('read', '1');
  return url.href;
}

// Keep identifiers such as CUDA separate from Korean case particles. Use only
// content-bearing terms; questions without any retain pure cosine ordering.
export function questionTerms(question: string) {
  const words =
    question
      .normalize('NFC')
      .toLowerCase()
      .match(/[가-힣]+|[a-z0-9]+/gu) ?? [];
  const terms = words
    .map((word) =>
      word.replace(
        /(?<=[가-힣]{2})(?:에서는|에서|에게|으로|에는|은|는|을|를|이|가|에|의|과|와|한)$/u,
        '',
      ),
    )
    .filter(
      (term) =>
        term.length > 1 &&
        ![
          '무엇',
          '무슨',
          '어떤',
          '어떻게',
          '왜',
          '이유',
          '인가요',
          '하나요',
          '알려줘',
          '하는',
          '대한',
        ].includes(term),
    );
  return [...new Set(terms)].slice(0, 16);
}

const discoveryStopWords = new Set(
  ('how what when why where does do is are should would might can could which ' +
    'the and for this that with about from into between versus many much more ' +
    'most of an than before after use using often 팀 문서 내용 자료 어떤 경우 무엇 ' +
    '무엇인가요 방법 어떻게 하는 정하나요 있나요 여부 알려 이유 세운 기준 얼마인가요 언제인가요'
  ).split(' '),
);

// Only decision questions need this extra ranking signal. A passage that
// explicitly states a selection criterion can be more useful than an overview.
const asksForDecision =
  /\b(?:when|which|should|choose|prefer|difference)\b|언제|어느|선택|고려|기준/u;
const comparesAlternatives =
  /\b(?:versus|vs|or|between)\b|대신|(?:^|\s)중(?:\s|$)|비교|차이|가운데/u;
const givesCriterion =
  /\b(?:the (?:answer|choice|decision) (?:depends|hinges) on|(?:choose|decide) based on whether|(?:choice|decision) is determined by)\b|(?:선택|판단)(?:은|는|이|가)?[^.!?]{0,25}(?:에 따라|에 달려)/u;

// On RLS-protected passages PostgreSQL cannot always push the expression-GIN
// predicate beneath the security barrier. Avoid expensive to_tsvector calls
// on rows that cannot satisfy the existing literal lexemes. Only anchors
// that the same simple parser emits unchanged are required; the exact
// original full-text predicate still decides every surviving candidate.
export const scopedLexicalQueries = `scoped_lexical_queries AS MATERIALIZED (
  SELECT plainto_tsquery('simple',array_to_string($10::text[],' ')) AS terms_query,
    plainto_tsquery('simple',array_to_string($11::text[],' ')) AS identifiers_query,
    ARRAY(SELECT term FROM unnest($10::text[]) AS t(term)
      WHERE tsvector_to_array(to_tsvector('simple',term))=ARRAY[term] ORDER BY length(term) DESC) AS terms_anchors,
    ARRAY(SELECT term FROM unnest($11::text[]) AS t(term)
      WHERE tsvector_to_array(to_tsvector('simple',term))=ARRAY[term] ORDER BY length(term) DESC) AS identifier_anchors
),`;

export const scopedLexicalPredicate = `(
  CASE WHEN cardinality($10::text[])=0 OR EXISTS (
    SELECT 1 FROM unnest(q.terms_anchors) AS t(term) WHERE strpos(s.search_body,term)=0
  ) THEN false ELSE to_tsvector('simple',s.search_body) @@ q.terms_query END
  OR CASE WHEN cardinality($11::text[])=0 OR EXISTS (
    SELECT 1 FROM unnest(q.identifier_anchors) AS t(term) WHERE strpos(s.search_body,term)=0
  ) THEN false ELSE to_tsvector('simple',s.search_body) @@ q.identifiers_query END
)`;

// Only a matching suffix of the final extracted segment can prove an end
// request. Search rank, segment position alone and nextOffset cannot prove it.
function endColumn(alias:'p'|'r'){
  const hit=alias+'.passage';
  return `, CASE WHEN (${hit}->>'segment')::int = (t.cmp_src_meta->>'segments')::int-1
    THEN substring((t.src_sctn_list->-1)->>'text' FROM (${hit}->>'offset')::int+1)
      = (${hit}->>'text') ELSE false END AS "verifiedEnd"`;
}

// Once a file has been resolved, use a bounded literal search for missing
// concepts instead of repeating the full vector scan. Recheck both the token
// and the visible tree in the same statement that reads the current revision.
export async function recallFilePassages(
  db:pg.Pool, origin:string, space:number, hash:string, fileId:string,
  model:string, terms:string[], numeric:boolean, verifyEnd=false,
){
  const {rows}=await timed('database_search',()=>transaction(db,async client=>{
    await client.query("SET LOCAL statement_timeout = '2s'");
    return client.query({
      name:verifyEnd?'comparison-file-end-v1':'comparison-file-recall-v1',
      text:aiTree+`, permitted AS (${tokenAccess('$2')})
        SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
          f.storage_id AS "storageId",f.reg_dt AS "registeredAt",os.display_name AS root,
          p.passage,m.relevance AS score,m.relevance AS "rankScore"${verifyEnd?endColumn('p'):''}
        FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr) JOIN object_storage os USING(storage_id)
        CROSS JOIN LATERAL (
          SELECT s.passage,s.sctn_sn,coalesce(s.search_body,lower(normalize(s.passage->>'text',NFC))) AS body
          FROM doc_cmp_sctn s WHERE t.cmp_sctn_ready AND s.artcl_idntfr=f.artcl_idntfr
          UNION ALL
          SELECT j.value,(j.ordinality-1)::int,lower(normalize(j.value->>'text',NFC))
          FROM jsonb_array_elements(CASE WHEN NOT t.cmp_sctn_ready THEN t.srch_sctn_list END)
            WITH ORDINALITY j
        ) p
        CROSS JOIN LATERAL (
          SELECT count(*)::float8/cardinality($5::text[]) AS relevance
          FROM unnest($5::text[]) AS tokens(term)
          WHERE strpos(p.body,term)>0
        ) m
        WHERE f.artcl_idntfr=$3 AND f.s3_objt_key IS NOT NULL
          AND t.idx_stts_cd='ready' AND t.prcs_stts_cd='ready' AND t.idx_mdl_nm=$4
          AND EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
          AND m.relevance>0
        ORDER BY ($6::boolean AND p.body ~ '[0-9]') DESC,m.relevance DESC,p.sctn_sn LIMIT 32`,
      values:[space,hash,fileId,model,terms,numeric],
    });
  }));
  return passageResults(rows,32,origin);
}

export async function searchPassages(
  db: pg.Pool,
  embeddings: EmbeddingProvider,
  origin: string,
  space: number,
  credential: { kind: 'web' | 'mcp'; hash: string },
  question: string,
  limit: number,
  fileId?: string,
  range?: SourceRange,
  filters: DocumentFilters & {officeFormat?:'xlsx'|'pptx'} & (
    { labelId?: string; candidateIds?: never } | { candidateIds?: string[]; labelId?: never }
  ) = {},
  folderId?: string,
  comparison?: {recallTerms?:string[];verifyEnd?:boolean;concepts?:string[][]},
) {
  const recallTerms=comparison?.recallTerms;
  const verifyEnd=!!comparison?.verifyEnd;
  const access = credential.kind === 'mcp' ? tokenAccess('$5') : sessionAccess;
  // Intersect with the authorized tree before ranking, including concept shortcuts.
  // Check live label membership in SQL rather than trusting a cached folder list.
  const diverse = filters.labelId || filters.candidateIds;
  const documentScope = (param: string) => filters.candidateIds
    ? `AND f.artcl_idntfr=ANY(${param}::uuid[])`
    : filters.labelId ? `AND EXISTS (
    SELECT 1 FROM team_item_label tl JOIN drive_label dl
      ON dl.space_id=tl.space_id AND dl.id=tl.label_id
    WHERE tl.space_id=$1 AND tl.label_id=${param}::uuid
      AND (tl.item_id=f.artcl_idntfr OR (dl.inherit AND tl.item_id=ANY(f.ids)))
  )` : '';
  const scopeArgs = filters.candidateIds ? [filters.candidateIds] : filters.labelId ? [filters.labelId] : [];
  const office=officeIntent(question,filters.officeFormat);
  const formatClause=office.format==='xlsx'?"AND lower(f.artcl_nm) LIKE '%.xlsx'":office.format==='pptx'?"AND lower(f.artcl_nm) LIKE '%.pptx'":'';
  // Explicit first-row questions need headers and the first data row together.
  // Read only the beginning of authorized matching files, before semantic
  // ranking can prefer a later row. Do not relax label or comparison scopes.
  if(office.first&&!range&&!filters.labelId&&!filters.candidateIds){
    const terms=questionTerms(question).filter(t=>!['엑셀','파일','xlsx','시트','첫번째','번째','첫째','첫행','확인','셀','위치','목록','이름','항목','자료','문서','first','row','excel'].includes(t));
    const {rows}=await db.query((credential.kind==='mcp'?aiTree:tree)+`,
      permitted AS (${access}), books AS (
       SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
        f.storage_id AS "storageId",t.srch_sctn_list,
        (SELECT count(*)::int FROM unnest($2::text[]) w WHERE
           strpos(lower(normalize(array_to_string(f.path,'/'))),w)>0) AS matches
       FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
       WHERE EXISTS(SELECT FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND f.s3_objt_key IS NOT NULL AND lower(f.artcl_nm) LIKE '%.xlsx'
        AND t.prcs_stts_cd='ready' AND t.srch_sctn_list->0 ? 'cells'
        AND ($3::uuid IS NULL OR f.artcl_idntfr=$3)
        AND ($6::uuid IS NULL OR $6=ANY(f.ids))
        AND ($7::text[] IS NULL OR ${catalogType('f')}=ANY($7))
        AND ($8::text IS NULL OR lower(f.project_nm)=lower($8))
        AND ${matchesKeyword('f','$9')}
      )
      SELECT "fileId",name,path,revision,"storageId",1::float8 AS score,matches::float8 AS "rankScore",
        srch_sctn_list->n AS passage FROM books
      CROSS JOIN LATERAL generate_series(0,least(2,jsonb_array_length(srch_sctn_list)-1)) n
      WHERE matches>0 OR $3 IS NOT NULL
      ORDER BY matches DESC,n,"fileId" LIMIT $4`,
      [space,terms,fileId??null,limit,credential.hash,folderId??null,typesForFilter(filters.documentType),filters.project??null,filters.keyword??null]);
    if(rows.length)return passageResults(rows,limit,origin);
  }
  const concept = recallTerms || office.format ? undefined : explanationConcept(question);
  if (concept) {
    const {rows} = await timed('concept_lookup', () => db.query((credential.kind==='mcp'?aiTree:tree) + `,
      permitted AS (${access})
      SELECT f.artcl_idntfr AS "fileId", f.artcl_nm AS name, f.path, f.cn_ver_no AS revision,f.storage_id AS "storageId",f.reg_dt AS "registeredAt",
        os.display_name AS root, 1 AS score, 1 AS "rankScore",
        jsonb_strip_nulls(jsonb_build_object('segment',e.segment,'offset',e."offset",'text',substr(source->>'text',e."offset"+1,650),
          'unit',source->>'unit','start',source->'start','end',source->'end','chapterTitle',source->'chapterTitle',
          'href',source->'href','tocPath',source->'tocPath','titleSource',source->'titleSource')) AS passage
      FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr) JOIN object_storage os USING(storage_id)
      CROSS JOIN LATERAL jsonb_array_elements(t.catalog_json->'chapterConcepts') c
      CROSS JOIN LATERAL jsonb_to_recordset(c->'evidence') AS e(segment int,"offset" int,text text)
      CROSS JOIN LATERAL (SELECT t.src_sctn_list->e.segment AS source) original
      WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND t.catalog_rev_no=f.cn_ver_no AND t.prcs_stts_cd='ready' AND f.s3_objt_key IS NOT NULL
        ${documentScope('$13')}
        AND c->>'label'=$2 AND ($3::uuid IS NULL OR f.artcl_idntfr=$3)
        AND ($6::uuid IS NULL OR $6=ANY(f.ids)) AND ($7::text[] IS NULL OR ${catalogType('f')}=ANY($7))
        AND ($8::text IS NULL OR lower(f.project_nm)=lower($8)) AND ${matchesKeyword('f','$9')}
        AND ($10::text IS NULL OR (source->>'unit'=$10 AND (source->>'start')::int BETWEEN $11 AND $12))
        AND e."offset" >= 0 AND length(e.text)>0 AND substr(source->>'text',e."offset"+1,length(e.text))=e.text
      ORDER BY ${diverse ? 'row_number() OVER (PARTITION BY f.artcl_idntfr ORDER BY e.segment,e."offset"),' : ''}
        f.artcl_idntfr,e.segment LIMIT $4`,
      [space,concept,fileId ?? null,limit,credential.hash,folderId ?? null,typesForFilter(filters.documentType),
        filters.project ?? null,filters.keyword ?? null,range?.unit ?? null,range?.start ?? null,range?.end ?? null,...scopeArgs]));
    if (rows.length) return passageResults(rows,limit,origin);
  }
  const vector = await questionEmbedding(
    embeddings,
    space,
    question,
    credential.kind,
    folderId,
  );
  // OpenAI v3 embeddings support shortening by retaining the leading dimensions.
  // Other models and short vectors keep exact search across every passage.
  const coarseVector =
    /^text-embedding-3-(small|large)@/.test(embeddings.model) &&
    vector.length > 128
      ? vector.slice(0, 128)
      : null;
  const shortlistSize = coarseVector ? 128 : 2147483647;
  const queryNorm = Math.sqrt(
    vector.reduce((sum, value) => sum + Math.fround(value) ** 2, 0),
  );
  const coarseNorm =
    coarseVector &&
    Math.sqrt(
      coarseVector.reduce((sum, value) => sum + Math.fround(value) ** 2, 0),
    );
  // Recheck the token after remote inference, in the same snapshot as the passages.
  const originalTerms = questionTerms(question);
  // For an authorized shortlist, use source-language aliases during both
  // candidate generation and final support checking. Count concepts, not synonyms.
  const groups=filters.candidateIds && comparison?.concepts?.length
    ? comparison.concepts.filter(group=>group.some(t=>t.length>=2)) : [];
  const aliases=groups.flatMap(group=>group.flatMap(questionTerms));
  const terms = aliases.length || recallTerms?.length
    ? [...new Set([...(recallTerms??[]),...originalTerms,...aliases])].slice(0,32)
    : originalTerms;
  const normalizedQuestion = question.normalize('NFC').toLowerCase();
  const decision =
    asksForDecision.test(normalizedQuestion) &&
    comparesAlternatives.test(normalizedQuestion) &&
    terms.length >= 2;
  const identifiers = [
    ...new Set(
      (question.match(/\b[A-Z][A-Z0-9]{2,}\b/g) ?? []).map((term) =>
        term.toLowerCase(),
      ),
    ),
  ]
    .slice(0, 16)
    .filter((term) => terms.includes(term));
  // The extension is optional. Retain the existing float arrays and both
  // candidate stages, replacing only the cosine calculation when enabled.
  const nativeCosine = process.env.CIBO_PGVECTOR === 'true';
  const spaceSearch = Boolean(!office.format && nativeCosine && coarseVector && !fileId && !range && !filters.candidateIds);
  // Only unscoped discovery with the calibrated model uses the evidence gate.
  const supportTerms =
    !fileId && !range && embeddings.model === 'text-embedding-3-small@1536'
      ? originalTerms.filter((term) => !discoveryStopWords.has(term))
      : null;
  const groupParam=nativeCosine?'$20':'$22';
  const bilingual=!!supportTerms && groups.length>=2 && groups.some(group=>group.length>1);
  const conceptGate=bilingual ? `OR (p.score>=0.30 AND (
    SELECT count(*) FROM jsonb_array_elements(${groupParam}::jsonb) g(terms)
    WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(g.terms) a(term)
      WHERE length(term)>=2 AND CASE WHEN term ~ '^[a-z0-9]+$' THEN term=ANY(p.words)
        ELSE strpos(p.body,term)>0 END)
  ) >= greatest(2,ceil(jsonb_array_length(${groupParam}::jsonb)*0.6)))` : '';
  // Only boost structural signals inside an already authorized search.
  const officeBoost = office.first ? ` + CASE WHEN p.sctn_sn=0 THEN 0.65 ELSE 0 END`
    : office.slides ? ` + CASE WHEN lower(p.artcl_nm) LIKE '%.pptx' AND terms.matches>=2 THEN
        (CASE WHEN p.passage ? 'tableCells' THEN 0.08 ELSE 0 END) +
        least(0.24,0.06*regexp_count(p.body,'(d[ ]*[+][ ]*[0-9]+|[0-9]+[ ]*(%|일|분|시간|주|개월|명))'))
        ELSE 0 END` : '';
  // A quantitative slide may be lexically precise even when most tokens
  // are dates. Require a title clue and two literal body terms in that case.
  const slideSupport = office.slides ? `OR (p.score>=0.30 AND lower(p.artcl_nm) LIKE '%.pptx'
    AND (p.passage ? 'tableCells' OR p.body ~ '(d[ ]*[+][ ]*[0-9]+|[0-9]+[ ]*(%|일|분|시간|주|개월))')
    AND (SELECT count(*) FROM unnest($10::text[]) w WHERE strpos(p.body,w)>0)>=2
    AND EXISTS(SELECT FROM unnest($10::text[]) w WHERE length(w)>=3
      AND w NOT IN ('pptx','슬라이드','제안서','발표자료','presentation','slides')
      AND strpos(lower(normalize(p.artcl_nm,NFC)),w)>0))` : '';
  const supportParam = nativeCosine ? '$16' : '$18';
  const keywordParam = nativeCosine ? '$17' : '$19';
  const folderParam = nativeCosine ? '$18' : '$20';
  const supportMaterialization = supportTerms ? 'MATERIALIZED' : 'NOT MATERIALIZED';
  // File and range searches rank all matching passages, but can still use
  // the trigger-maintained prefix. Checking cardinality on full vectors can
  // force a sequential scan and detoast embeddings from unrelated files.
  const storedPrefix = coarseVector ? 'i.prefix' : 'i.emb_vctr[1:cardinality($14::real[])]';
  const prefixScore = nativeCosine
    ? `SELECT nullif(1 - (${storedPrefix}::public.vector OPERATOR(public.<=>) ($14::real[])::public.vector), 'NaN'::float8) AS sim`
    : `SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x))*$17::float8,0) AS sim
       FROM unnest(${storedPrefix},$14::real[]) AS v(x,y)`;
  const coarseRank = `CASE WHEN $14::real[] IS NOT NULL AND p.total>$15 THEN
            coalesce((
              SELECT coalesce(0.7*sim + p.matches,sim) FROM (
                ${prefixScore}
              ) prefix
            ), coalesce(p.matches,0)) + p.identifier_boost
            END`;
  const fullScore = nativeCosine
    ? `SELECT nullif(1 - (i.emb_vctr::public.vector OPERATOR(public.<=>) ($2::real[])::public.vector), 'NaN'::float8) AS score`
    : `SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x))*$16::float8,0) AS score
       FROM unnest(i.emb_vctr,$2::real[]) AS v(x,y)`;
  // Range searches need ranking inside the requested interval. For whole-space
  // searches combine compact semantic candidates with exact lexical matches.
  const scopedLexical = spaceSearch && isRootScopedRequest();
  const candidates = spaceSearch ? `
    ${scopedLexical ? scopedLexicalQueries : ''}
    semantic_candidates AS MATERIALIZED (
      SELECT i.artcl_idntfr,i.sctn_sn
      FROM eligible f JOIN doc_sctn_prefix i USING(artcl_idntfr)
      WHERE f.cmp_sctn_ready AND i.dims=cardinality($2::real[])
      ORDER BY i.prefix::public.vector OPERATOR(public.<=>) ($14::real[])::public.vector,
        i.artcl_idntfr,i.sctn_sn LIMIT 512
    ), candidate_keys AS MATERIALIZED (
      SELECT * FROM semantic_candidates
      UNION
      SELECT s.artcl_idntfr,s.sctn_sn FROM eligible f JOIN doc_cmp_sctn s USING(artcl_idntfr)
      ${scopedLexical ? 'CROSS JOIN scoped_lexical_queries q' : ''}
      WHERE f.cmp_sctn_ready AND ${scopedLexical ? scopedLexicalPredicate : `(
        to_tsvector('simple',s.search_body) @@ plainto_tsquery('simple',array_to_string($10::text[],' '))
        OR to_tsvector('simple',s.search_body) @@ plainto_tsquery('simple',array_to_string($11::text[],' '))
      )`}
      UNION
      SELECT s.artcl_idntfr,s.sctn_sn FROM eligible f JOIN doc_cmp_sctn s USING(artcl_idntfr)
      WHERE f.cmp_sctn_ready AND s.search_body IS NULL AND s.passage->>'text' IS NOT NULL
    ),` : '';
  // Expand each authorized passage array once. Per-vector JSON subscripts can
  // repeatedly decompress a large document and dominate search time.
  const { rows } = await timed('database_search', () =>
    transaction(db, async (client) => {
      await client.query(recallTerms ? "SET LOCAL statement_timeout = '2s'" : "SET LOCAL statement_timeout = '8s'");
      // Only SQL plans are reused. Values, token authorization and the root
      // policy are evaluated on every call, including expanded lookups.
      const variant=[nativeCosine,spaceSearch,scopedLexical,!!coarseVector,!!supportTerms,
        !!filters.candidateIds,!!recallTerms,isRootScopedRequest(),verifyEnd,bilingual].map(Number).join('');
      return client.query({
        name:comparison && credential.kind==='mcp' && !filters.labelId && !office.format && !office.slides ? 'comparison-v1-'+variant : undefined,
        text:(credential.kind==='mcp'?aiTree:tree) +
          `,
        permitted AS (${access}), eligible AS MATERIALIZED (
          SELECT f.artcl_idntfr, f.cn_ver_no, f.artcl_nm, f.path, t.cmp_sctn_ready,t.srch_sctn_list
          FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
          WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
            ${documentScope(nativeCosine ? '$19' : '$21')}
            ${formatClause}
            AND t.idx_stts_cd='ready' AND t.prcs_stts_cd='ready' AND t.idx_mdl_nm=$3
            AND f.s3_objt_key IS NOT NULL AND ($6::uuid IS NULL OR f.artcl_idntfr=$6)
            AND (${folderParam}::uuid IS NULL OR ${folderParam}=ANY(f.ids))
            AND ($12::text[] IS NULL OR ${catalogType('f')}=ANY($12))
            AND ($13::text IS NULL OR lower(f.project_nm)=lower($13))
            AND ${matchesKeyword('f',keywordParam)}
        ), ${candidates} passages AS MATERIALIZED (
          SELECT f.artcl_idntfr, f.cn_ver_no, f.artcl_nm, f.path,
            p.sctn_sn,p.passage,p.body
          FROM eligible f CROSS JOIN LATERAL (
            SELECT s.sctn_sn,s.passage,coalesce(s.search_body,lower(normalize(s.passage->>'text',NFC))) AS body
            FROM doc_cmp_sctn s
            ${spaceSearch ? 'JOIN candidate_keys k USING(artcl_idntfr,sctn_sn)' : ''}
            WHERE f.cmp_sctn_ready AND s.artcl_idntfr=f.artcl_idntfr
              AND ($7::text IS NULL OR (s.unit=$7 AND s.start_pos::int BETWEEN $8 AND $9))
            UNION ALL
            SELECT (j.ordinality-1)::int,j.value,lower(normalize(j.value->>'text',NFC))
            FROM jsonb_array_elements(CASE WHEN NOT f.cmp_sctn_ready THEN f.srch_sctn_list END) WITH ORDINALITY j
            WHERE $7::text IS NULL OR (j.value->>'unit'=$7 AND (j.value->>'start')::int BETWEEN $8 AND $9)
          ) p
        ), lexical AS MATERIALIZED (
          SELECT p.*,
            ${recallTerms ? '0.6' : '0.3'}*terms.matches/nullif(cardinality($10::text[]),0) AS matches,
            CASE WHEN cardinality($11::text[])>0 AND
              p.body ~ ('(^|[^a-z0-9])(' || array_to_string($11::text[],'|') || ')([^a-z0-9]|$)')
              THEN 0.25 ELSE 0 END ${officeBoost} AS identifier_boost,
            count(*) OVER () AS total
          FROM passages p
          CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE strpos(p.body,term)>0)::float8 AS matches
            FROM unnest($10::text[]) AS terms(term)
          ) terms
        ), shortlist AS MATERIALIZED (
          SELECT p.artcl_idntfr,p.cn_ver_no,p.artcl_nm,p.path,p.sctn_sn,p.passage,${supportTerms ? 'p.body' : 'NULL::text AS body'},p.matches,p.identifier_boost
          FROM lexical p JOIN ${coarseVector ? 'doc_sctn_prefix' : 'doc_sctn_idx'} i USING(artcl_idntfr,sctn_sn)
          WHERE ${coarseVector ? 'i.dims' : 'cardinality(i.emb_vctr)'}=cardinality($2::real[])
          ORDER BY ${filters.candidateIds && coarseVector
            ? `row_number() OVER (PARTITION BY p.artcl_idntfr ORDER BY ${coarseRank} DESC NULLS LAST,p.sctn_sn)`
            : `${coarseRank} DESC NULLS LAST`}, p.artcl_idntfr, p.sctn_sn
          LIMIT $15
        ), scored AS ${supportMaterialization} (
          SELECT p.*,sim.score
          FROM shortlist p JOIN doc_sctn_idx i USING(artcl_idntfr,sctn_sn)
          CROSS JOIN LATERAL (
            ${fullScore}
          ) sim
        ), support AS ${supportMaterialization} (
          SELECT p.*, CASE WHEN ${supportParam}::text[] IS NOT NULL
            AND p.score >= 0.30 AND p.score < 0.45
            THEN regexp_split_to_array(p.body COLLATE "C",'[^a-z0-9]+')
            END AS words
          FROM scored p
        ), ranked AS (
          SELECT p.*,coalesce(0.7*p.score + p.matches,p.score) + p.identifier_boost AS relevance
          FROM support p
          WHERE (p.score > 0 OR (p.score IS NOT NULL AND coalesce(p.matches,0) > 0))
          AND (${supportParam}::text[] IS NULL OR p.score >= 0.45 OR (
            p.score >= 0.30 AND cardinality(${supportParam}) > 0 AND
            (SELECT count(*) >= least(
                4,
                greatest(2, ceil(cardinality(${supportParam}) * 0.4)),
                cardinality(${supportParam})
              )
              AND (
                cardinality(${supportParam}) < 6 OR
                coalesce(bool_or(term_order > cardinality(${supportParam})
                  - greatest(2, cardinality(${supportParam}) / 3)), false)
              )
              FROM unnest(${supportParam}) WITH ORDINALITY AS terms(term,term_order)
              WHERE CASE WHEN term ~ '^[a-z0-9]+$' THEN term=ANY(p.words)
                ELSE strpos(p.body,term)>0 END
            )
          ) ${conceptGate} ${slideSupport})
          ORDER BY ${diverse ? `row_number() OVER (PARTITION BY p.artcl_idntfr
            ORDER BY coalesce(0.7*p.score + p.matches,p.score) + p.identifier_boost DESC,p.score DESC,p.sctn_sn),` : ''}
            relevance DESC,p.score DESC,p.artcl_idntfr,p.sctn_sn LIMIT $4
        )
        SELECT r.artcl_idntfr AS "fileId",r.artcl_nm AS name,r.path,r.score,r.relevance AS "rankScore",
          r.cn_ver_no AS revision,a.storage_id AS "storageId",a.reg_dt AS "registeredAt",r.passage,os.display_name AS root${verifyEnd?endColumn('r'):''}
        FROM ranked r JOIN doc_artcl a USING(artcl_idntfr) JOIN object_storage os USING(storage_id)
        ${verifyEnd?'JOIN doc_artcl_txt t USING(artcl_idntfr)':''}
        ORDER BY r.relevance DESC,r.score DESC,r.artcl_idntfr,r.sctn_sn`,
        values:[
          space,
          vector,
          embeddings.model,
          decision && !diverse ? Math.max(limit, 24) : limit,
          credential.hash,
          fileId ?? null,
          range?.unit ?? null,
          range?.start ?? null,
          range?.end ?? null,
          terms,
          identifiers,
          typesForFilter(filters.documentType),
          filters.project ?? null,
          coarseVector,
          shortlistSize,
          ...(nativeCosine ? [] : [queryNorm, coarseNorm]),
          supportTerms,
          filters.keyword ?? null,
          folderId ?? null,
          ...scopeArgs,
          ...(bilingual?[JSON.stringify(groups)]:[]),
        ],
      });
    }),
  ).catch((error: unknown) => {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === '57014'
    )
      throw new HttpError(
        504,
        '본문 검색 시간이 초과됐습니다. 파일이나 페이지 범위를 좁혀 다시 검색하세요.',
      );
    throw error;
  });
  if (decision) {
    for (const row of rows) {
      const body = row.passage.text.normalize('NFC').toLowerCase();
      if (
        givesCriterion.test(body) &&
        terms.filter((term) => body.includes(term)).length >= 2
      )
        row.rankScore += 0.12;
    }
    rows.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score);
  }
  return passageResults(rows,limit,origin);
}

function passageResults(rows: pg.QueryResultRow[], limit: number, origin: string) {
  const results = rows.slice(0, limit).map(({ passage, ...file }) => ({
    ...file,
    ...passage,
    ...officeDetails(passage,passage.offset,(offset,length)=>previewLink(origin,file.fileId,passage.segment,offset,length,file.revision)),
    ...(passage.unit === 'chapter' && {
      sourceLabel: epubSourceLabel(passage),
    }),
    previewUrl: previewLink(
      origin,
      file.fileId,
      passage.segment,
      passage.offset,
      Array.from(passage.text).length,
      file.revision,
      /\.(pdf|md)$/i.test(file.name),
    ),
    downloadUrl: new URL('/api/files/' + file.fileId, origin).href,
  }));
  // Index groups into the original ranked list so MCP clients can cite every
  // passage independently without receiving a second copy of document text.
  return groupPassages(results);
}

export function groupPassages<T extends {fileId:string;revision:number;unit:string;start:number;segment:number}>(results:T[]) {
  const groups = new Map<string, number[]>();
  results.forEach((hit, index) => {
    const unit =
      hit.unit === 'chapter' || hit.unit === 'page' ? hit.start : hit.segment;
    const key = JSON.stringify([hit.fileId, hit.revision, hit.unit, unit]);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  return results.length
    ? { results, groups: [...groups.values()] }
    : { results };
}
