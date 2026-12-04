import { navigationPattern, prosePattern } from './comparison-passages.js';
import {
  catalogType,
  typesForFilter,
  matchesKeyword,
  type DocumentType,
} from './document-catalog.js';
import { questionEmbedding } from './question-embedding.js';
import { timed, timedSync } from './mcp-timing.js';
import type pg from 'pg';
import type { EmbeddingProvider } from './embeddings.js';
import { tree } from './drive-reads.js';
import {
  previewLink,
  questionTerms,
  sessionAccess,
  tokenAccess,
} from './evidence-search.js';
import { epubSourceLabel } from './passages.js';

type Options = {
  question: string;
  topic?: string;
  topicAliases?: string[];
  folderId?: string;
  fileIds?: string[];
  limit: number;
  offset: number;
  responseMode?: 'compact' | 'detailed';
  includeCover?: boolean;
  includeToc?: boolean;
  evidencePerBook?: number;
  documentType?: DocumentType;
  includeWorkDocuments?: boolean;
  project?: string;
  keyword?: string;
};

const asksForContents =
  /목[ \t]*차|차[ \t]*례|장(?:[· /]절)?[ \t]*구성|\b(?:table of contents|toc|chapter outline)\b/iu;

function bodyExcerptStart(text: string, terms: string[], length: number) {
  // A single extracted page or paragraph can contain headings and a later
  // answer. Move the excerpt to the line with the strongest lexical match.
  let start = 0;
  let best = 0;
  for (const line of text.matchAll(/^[^\S\n]*([^\s#][^\n]*)/gmu)) {
    const value = line[1];
    if (value.length < 18 || /[.·…]{3,}\s*\d+\s*$/u.test(value)) continue;
    const prefix = value.normalize('NFC').toLowerCase().slice(0, length);
    const matches = terms.filter((term) => prefix.includes(term)).length;
    if (matches > best) {
      best = matches;
      start = line.index + line[0].length - value.length;
    }
  }
  return start;
}

function termPattern(terms: Iterable<string>) {
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    Array.from(terms)
      .flatMap((term) =>
        /^[a-z0-9]+$/.test(term)
          ? ['\\m' + escape(term) + '\\M']
          : [...new Set([term, term.normalize('NFD')])].map(escape),
      )
      .join('|') || null
  );
}

// Select the page of books first. One authorized database snapshot supplies
// the titles, samples and cover availability after remote embedding latency.
// Sort compact passage identifiers, then fetch full text for the bounded evidence pool.
export async function compareDocuments(
  db: pg.Pool,
  embeddings: EmbeddingProvider,
  origin: string,
  space: number,
  credential: { kind: 'web' | 'mcp'; hash: string },
  options: Options,
) {
  const paired =
    !options.fileIds &&
    !options.documentType &&
    /제안\s*요청서|\brfp\b|request for proposal/iu.test(options.question) &&
    /회의\s*록|meeting minutes/iu.test(options.question) &&
    /최근|최신|\blatest\b|most recent/iu.test(options.question) &&
    !/모든|전체|\b(?:all|every)\b/iu.test(options.question);
  const terms = questionTerms(options.question);
  const discoveryTerms = options.topic
    ? [options.topic]
    : options.fileIds || (options.folderId && !paired)
      ? []
      : terms.filter(
          (term) =>
            ![
              '관련',
              '서적',
              '서적을',
              '도서',
              '도서들',
              '자료',
              '책들',
              '보여줘',
              '찾아줘',
              '추천',
              '비교',
              '핵심',
            ].includes(term),
        );
  const topics = new Set(
    [...discoveryTerms, ...(options.topicAliases ?? [])].map((term) =>
      term.normalize('NFC').toLowerCase(),
    ),
  );
  const pythonNames = ['python', '파이썬', '파이선'];
  if (pythonNames.some((name) => topics.has(name)))
    pythonNames.forEach((name) => topics.add(name));
  if (topics.has('역사') || topics.has('history'))
    ['역사', 'history', '한국사', '현대사', '근현대사', '세계사'].forEach(
      (name) => topics.add(name),
    );
  if (topics.has('한국사'))
    ['한국현대사', '한국근현대사'].forEach((name) => topics.add(name));
  const pattern = termPattern(topics);
  // Korean literals have no case variants and need no word-boundary checks.
  const topicTerms = [...topics];
  const literalMatches =
    topicTerms.length > 0 &&
    topicTerms.every((term) => /^[가-힣 ]+$/u.test(term))
      ? topicTerms.flatMap((term) => [term, term.normalize('NFD')])
      : null;
  const contentsRequested = asksForContents.test(options.question);
  const compact = options.responseMode === 'compact';
  const includeToc = options.includeToc ?? (!compact || contentsRequested);
  const includeCover = options.includeCover ?? !compact;
  const workMode =
    paired ||
    options.includeWorkDocuments === true ||
    Boolean(options.documentType || options.project || options.keyword);
  const vector = await questionEmbedding(
    embeddings,
    space,
    options.question,
    credential.kind === 'web' ? 'compare-web' : 'compare',
    options.folderId,
  );
  // PostgreSQL stores real[] values. Use the same precision for the norm, which
  // is independent of the passage and needs to be computed only once.
  const queryNorm = Math.sqrt(
    vector.reduce((sum, component) => {
      const value = Math.fround(component);
      return sum + value * value;
    }, 0),
  );
  const cosine =
    process.env.CIBO_PGVECTOR === 'true'
      ? `SELECT nullif(1 - (i.emb_vctr::public.vector OPERATOR(public.<=>) ($2::real[])::public.vector), 'NaN'::float8) AS sim WHERE $14::float8 > 0`
      : `SELECT sum(x::float8*($2::real[])[n])/nullif(sqrt(sum(x::float8*x))*$14::float8,0) AS sim
        FROM unnest(i.emb_vctr) WITH ORDINALITY v(x,n)`;
  const {
    rows: [page],
  } = await timed('database_search', () =>
    db.query(
      tree +
        `,
    permitted AS (${credential.kind === 'web' ? sessionAccess : tokenAccess('$5')}),
    scoped AS MATERIALIZED (
      SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.cn_ver_no AS revision,
        CASE WHEN $15::boolean THEN a.project_nm END AS project,
        CASE WHEN $24::boolean AND ${catalogType('a')}='unclassified' THEN
          CASE WHEN a.artcl_nm ~* '제안[ ]*요청서|rfp' THEN 'proposal'
               WHEN a.artcl_nm ~* '회의[ ]*록|meeting minutes' THEN 'meeting'
               ELSE 'unclassified' END
          WHEN $15::boolean THEN ${catalogType('a')} END AS document_type,
        CASE WHEN $24::boolean THEN substring(
          t.src_sctn_list->0->>'text' FROM '(?:회의일시?|일시|meeting date)[[:space:]:：]*(20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01]))'
        ) END AS meeting_date,
        os.display_name AS root
      FROM tree a JOIN object_storage os USING(storage_id) LEFT JOIN doc_artcl_txt t ON $15::boolean AND t.artcl_idntfr=a.artcl_idntfr
      WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND a.s3_objt_key IS NOT NULL AND
          (lower(a.artcl_nm) ~ '[.](pdf|epub)$' OR ($15::boolean AND lower(a.artcl_nm) ~ '[.](docx|md|txt)$'))
        AND ($16::text[] IS NULL OR ${catalogType('a')}=ANY($16))
        AND ($17::text IS NULL OR lower(a.project_nm)=lower($17)
          OR ($24 AND a.project_nm IS NULL AND strpos(lower(concat_ws(' ',a.artcl_nm,t.src_sctn_list->0->>'text')),lower($17))>0))
        AND ${matchesKeyword('a', '$23')}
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
      CROSS JOIN LATERAL (${cosine}) cosine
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
    ), available_pairs AS (
      SELECT lower(project) AS project FROM candidates
      WHERE $24 AND project IS NOT NULL AND document_type IN ('proposal','meeting')
      GROUP BY lower(project) HAVING count(DISTINCT document_type)=2
    ), paired_project AS (
      SELECT coalesce((SELECT lower(name) FROM requested_project),
        (SELECT min(project) FROM available_pairs HAVING count(*)=1)) AS name
    ), ordered_candidates AS (
      SELECT *,row_number() OVER (ORDER BY type_position,least(rank,2),
        topical_sections DESC,strength DESC NULLS LAST,rank,name,id) AS display_order
      FROM (
        SELECT *,CASE WHEN $24 AND (SELECT name FROM paired_project) IS NOT NULL THEN
          row_number() OVER (PARTITION BY document_type ORDER BY
            CASE WHEN document_type='meeting' THEN meeting_date END DESC NULLS LAST,
            least(rank,2),topical_sections DESC,strength DESC NULLS LAST,rank,name,id)
          ELSE row_number() OVER (ORDER BY least(rank,2),topical_sections DESC,strength DESC NULLS LAST,rank,name,id)
          END AS type_position
        FROM candidates
        WHERE NOT $24 OR (document_type IN ('proposal','meeting') AND
          ((SELECT name FROM paired_project) IS NULL OR lower(project)=(SELECT name FROM paired_project)))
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
      coalesce((SELECT json_agg(books ORDER BY display_order) FROM books),'[]') AS books`,
      [
        space,
        vector,
        options.folderId ?? null,
        options.fileIds ?? null,
        credential.hash,
        pattern,
        options.limit,
        options.offset,
        embeddings.model,
        terms,
        includeToc,
        includeCover,
        options.evidencePerBook ?? (compact ? 1 : 3),
        queryNorm,
        workMode,
        typesForFilter(options.documentType),
        options.project ?? null,
        contentsRequested,
        navigationPattern,
        termPattern(terms),
        prosePattern,
        literalMatches,
        options.keyword ?? null,
        paired,
        options.question.normalize('NFC'),
      ],
    ),
  );

  const toBook = (book: {
    id: string;
    name: string;
    revision: number;
    root: string;
    meeting_date: string | null;
    cover: boolean;
    rank: number;
    topical_sections: number;
    contents: { label: string; segment: number }[];
    outline: { label: string; segment: number | null; page: string }[];
    title: string | null;
    project: string | null;
    document_type: DocumentType;
    catalog: null | {
      topics: string[];
      extracts: Array<{
        segment: number;
        offset: number;
        text: string;
        unit: string;
        start: number;
      }>;
    };
    author: string | null;
    segments: number;
    idx_stts_cd: string;
    idx_mdl_nm: string;
    prcs_stts_cd: string;
    samples: Array<
      Parameters<typeof epubSourceLabel>[0] & {
        unit: string;
        segment: number;
        offset: number;
        text: string;
      }
    >;
  }) => {
    const dedicated = /\.(pdf|epub|md)$/i.test(book.name);
    const evidence = book.samples.map((s) => {
      const length = compact ? 160 : 320;
      const start = contentsRequested
        ? 0
        : bodyExcerptStart(s.text, terms, length);
      const chars = Array.from(s.text.slice(start)).slice(0, length);
      const offset = s.offset + Array.from(s.text.slice(0, start)).length;
      return {
        text: chars.join(''),
        location:
          s.unit === 'chapter'
            ? epubSourceLabel(s)
            : s.start +
              ({ page: '페이지', line: '줄', paragraph: '문단' }[
                s.unit as 'page' | 'line' | 'paragraph'
              ] ?? ''),
        previewUrl: readerLink(
          origin,
          book.id,
          s.segment,
          offset,
          chars.length,
          book.revision,
          dedicated,
        ),
      };
    });
    return {
      fileId: book.id,
      root: book.root,
      ...(paired &&
        book.document_type === 'meeting' && { meetingDate: book.meeting_date }),
      revision: book.revision,
      name: book.name,
      title: book.title || book.name,
      author: book.author,
      contents: [...book.contents, ...book.outline].map((entry) => entry.label),
      toc: [
        ...book.contents,
        ...book.outline.filter((entry) => entry.segment !== null),
      ].map((entry) => ({
        label: entry.label,
        previewUrl: readerLink(
          origin,
          book.id,
          entry.segment ?? undefined,
          0,
          0,
          book.revision,
        ),
      })),
      matchedIn: ['title', 'toc', 'body', 'semantic', 'selected'][book.rank],
      hasCover: Boolean(book.cover),
      ...(options.includeCover === true && book.cover
        ? {
            coverUrl: new URL(
              '/api/files/' + book.id + '/thumbnail?revision=' + book.revision,
              origin,
            ).href,
          }
        : {}),
      ...(compact
        ? {
            relevance:
              book.rank < 2 ||
              (!page.direct_metadata &&
                book.rank === 2 &&
                book.topical_sections >= 4)
                ? 'direct'
                : book.rank < 4
                  ? 'adjacent'
                  : 'selected',
          }
        : {}),

      ...(workMode
        ? { documentType: book.document_type, project: book.project }
        : {}),
      ...(workMode || book.catalog?.topics.length
        ? { topics: book.catalog?.topics ?? [] }
        : {}),
      ...(book.catalog?.extracts[0]
        ? {
            summary: {
              text: book.catalog.extracts[0].text,
              previewUrl: readerLink(
                origin,
                book.id,
                book.catalog.extracts[0].segment,
                book.catalog.extracts[0].offset,
                Array.from(book.catalog.extracts[0].text).length,
                book.revision,
                dedicated,
              ),
              coverage: 'sampled',
            },
          }
        : {}),
      evidence,
      totalSegments: book.segments,
      coverage: evidence.length ? 'sampled' : 'no_evidence',
      extractionStatus: book.prcs_stts_cd,
      indexStatus:
        book.idx_stts_cd === 'ready' && book.idx_mdl_nm !== embeddings.model
          ? 'different_model'
          : book.idx_stts_cd,
      readMore: { fileId: book.id, offset: 0 },
      previewUrl: dedicated
        ? readerLink(origin, book.id)
        : new URL('/api/files/' + book.id, origin).href,
    };
  };
  const books = timedSync('evidence_projection', () =>
    (page.books as Parameters<typeof toBook>[0][]).map(toBook),
  );
  return {
    books,
    totalCandidates: page.total,
    ...(page.limited ? { semanticScopeLimited: true } : {}),
    nextOffset:
      options.offset + books.length < page.total
        ? options.offset + books.length
        : null,
  };
}

function readerLink(
  origin: string,
  fileId: string,
  segment?: number,
  offset = 0,
  length = 0,
  revision = 0,
  dedicated = true,
) {
  const url = new URL(
    segment === undefined
      ? '/'
      : previewLink(origin, fileId, segment, offset, length, revision),
    origin,
  );
  url.searchParams.set('file', fileId);
  if (dedicated) url.searchParams.set('read', '1');
  return url.href;
}

export async function comparisonCovers(
  db: pg.Pool,
  space: number,
  hash: string,
  items: { fileId: string; revision: number }[],
  includeImages = true,
) {
  const { rows } = await db.query(
    tree +
      `,
    permitted AS (${tokenAccess('$4')})
    SELECT a.artcl_idntfr AS id,CASE WHEN $5::boolean THEN encode(t.thmb_img,'base64') END AS cover
    FROM tree a JOIN unnest($2::uuid[],$3::int[]) requested(id,rev)
      ON a.artcl_idntfr=requested.id AND a.cn_ver_no=requested.rev
    LEFT JOIN doc_artcl_txt t USING (artcl_idntfr)
    WHERE a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub|docx|md|txt)$'
      AND EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)`,
    [
      space,
      items.map((x) => x.fileId),
      items.map((x) => x.revision),
      hash,
      includeImages,
    ],
  );
  return Object.fromEntries(
    rows.map((row) => [row.id, row.cover?.replace(/\s/g, '') ?? null]),
  );
}

type Comparison = Awaited<ReturnType<typeof compareDocuments>>;

const comparisonCell = (s: string) =>
  s
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\\|[\]*_`]/g, '\\$&');

export function compactComparison(result: Comparison, offset: number) {
  const short = (value: string, size: number) =>
    Array.from(value.normalize('NFC')).slice(0, size).join('');
  const books = result.books.map((book) => ({
    root: short(book.root, 64),
    ...(book.meetingDate !== undefined && { meetingDate: book.meetingDate }),
    fileId: book.fileId,
    revision: book.revision,
    // Already-installed widgets may use the filename extension rather than format.
    name:
      short(book.name.replace(/\.(pdf|epub|docx|md|txt)$/i, ''), 64) +
      (book.name.match(/\.(pdf|epub|docx|md|txt)$/i)?.[0] ?? ''),
    title: short(book.title, 100),
    author: book.author ? short(book.author, 60) : null,
    format: book.name.split('.').at(-1)?.toUpperCase(),
    relevance: book.relevance,
    matchedIn: book.matchedIn,
    hasCover: book.hasCover,
    coverUrl: book.coverUrl,
    previewUrl: book.previewUrl,
    evidence: book.evidence.map((hit) => ({
      ...hit,
      location: short(hit.location, 100),
    })),
    ...(book.toc.length ? { toc: book.toc } : {}),
    ...(book.documentType
      ? {
          documentType: book.documentType,
          project: book.project,
        }
      : {}),
    topics: book.documentType ? book.topics : undefined,
    summary: book.documentType ? book.summary : undefined,
    coverage: book.coverage,
    totalSegments: book.totalSegments,
    indexStatus: book.indexStatus,
  }));
  const data = {
    books,
    totalCandidates: result.totalCandidates,
    nextOffset: result.nextOffset,
    semanticScopeLimited: result.semanticScopeLimited,
    outlineOmitted: undefined as boolean | undefined,
    evidenceLimited: undefined as boolean | undefined,
  };
  const present = () =>
    [
      (data.books.some((book) => book.documentType)
        ? '문서 후보 '
        : '도서 후보 ') +
        data.totalCandidates +
        ' · 질문 근거',
      ...data.books.map((book) => {
        const hit = book.evidence[0];
        const metadata =
          (book.documentType
            ? ' · 저장소 ' +
              comparisonCell(book.root) +
              ' · 유형 ' +
              book.documentType +
              (book.project
                ? ' · 프로젝트 ' + comparisonCell(book.project)
                : '')
            : '') +
          (book.topics?.length
            ? ' · 주제 ' + comparisonCell(book.topics.join(', '))
            : '');
        const summary =
          book.summary && book.summary.previewUrl !== hit?.previewUrl
            ? '\n  - 문서 개요 참고: ' +
              comparisonCell(book.summary.text) +
              ' [원문](' +
              book.summary.previewUrl +
              ')'
            : '';
        return (
          '- ' +
          comparisonCell(book.title) +
          (book.author ? ' · ' + comparisonCell(book.author) : '') +
          metadata +
          ' — ' +
          (hit ? comparisonCell(hit.text) : '확인된 근거 없음') +
          (book.meetingDate !== undefined
            ? ' · ' + (book.meetingDate ?? '회의일 미확인')
            : '') +
          ' [' +
          (hit ? '근거' : '원문') +
          '](' +
          (hit?.previewUrl ?? book.previewUrl) +
          ')' +
          summary
        );
      }),
      ...(data.nextOffset === null ? [] : ['다음 offset ' + data.nextOffset]),
    ].join('\n');
  const size = () =>
    Buffer.byteLength(
      JSON.stringify({
        structuredContent: data,
        content: [{ type: 'text', text: present() }],
      }),
    );
  // Preserve complete book entries and stable paging when a long multilingual result
  // would exceed the wire budget. Reserve room for the JSON-RPC envelope.
  for (const extent of [96, 64]) {
    if (size() <= 4800) break;
    for (const book of data.books) {
      for (const hit of book.evidence) {
        const shortened = Array.from(hit.text).slice(0, extent).join('');
        if (shortened === hit.text) continue;
        hit.text = shortened;
        const citation = new URL(hit.previewUrl);
        citation.searchParams.set(
          'length',
          String(Array.from(shortened).length),
        );
        hit.previewUrl = citation.href;
      }
    }
  }
  for (let i = data.books.length - 1; i >= 0 && size() > 4800; i--) {
    data.books[i].summary = undefined;
  }
  while (data.books.length > 1 && size() > 4800) {
    data.books.pop();
    data.nextOffset = offset + data.books.length;
  }
  if (data.books.length === 1 && size() > 4800) {
    const first = data.books[0];
    if (first.toc) {
      delete first.toc;
      data.outlineOmitted = true;
    }
    if (size() > 4800) first.summary = undefined;
    while (first.evidence.length > 1 && size() > 4800) {
      first.evidence.pop();
      data.evidenceLimited = true;
    }
  }
  // Keep the existing candidate page and representative evidence. Add
  // optional book catalog fields only when they fit the remaining wire budget.
  for (const [index, book] of data.books.entries()) {
    if (book.documentType) continue;
    const catalog = result.books[index];
    if (catalog.topics?.length) {
      book.topics = catalog.topics.slice(0, 2);
      if (size() > 4800) book.topics = undefined;
    }
    if (
      catalog.summary &&
      catalog.summary.previewUrl !== book.evidence[0]?.previewUrl
    ) {
      book.summary = catalog.summary;
      if (size() > 4800) book.summary = undefined;
    }
  }
  return { data, summary: present() };
}

export function comparisonTable(result: Comparison) {
  const lines = [
    result.books.some(
      (book) => book.documentType && book.documentType !== 'book',
    )
      ? '| 문서 | 대표 근거 | 출처 | 확인 범위 |'
      : '| 도서 | 대표 근거 | 출처 | 확인 범위 |',
    '|---|---|---|---|',
  ];
  for (const book of result.books) {
    const hit = book.evidence[0];
    lines.push(
      '| ' +
        comparisonCell(book.title) +
        ' · ' +
        comparisonCell(book.root) +
        ' | ' +
        comparisonCell(hit?.text ?? '확인된 근거 없음') +
        ' | ' +
        (hit
          ? '[' + comparisonCell(hit.location) + '](' + hit.previewUrl + ')'
          : '[원문](' + book.previewUrl + ')') +
        ' | 대표 근거 ' +
        book.evidence.length +
        '개 / 전체 본문 조각 ' +
        book.totalSegments +
        '개 |',
    );
  }
  return (
    lines.join('\n') +
    '\n후보 ' +
    result.totalCandidates +
    '권' +
    (result.nextOffset === null ? '' : ' · 다음 offset ' + result.nextOffset)
  );
}
