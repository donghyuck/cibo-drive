import type pg from 'pg';
import type { EmbeddingProvider } from './embeddings.js';
import { tree } from './drive-reads.js';
import { previewLink, questionTerms, tokenAccess } from './evidence-search.js';
import { epubSourceLabel } from './passages.js';

type Options = {
  question: string;
  topic?: string;
  topicAliases?: string[];
  folderId?: string;
  fileIds?: string[];
  limit: number;
  offset: number;
};

// Select the page of books first. One authorized database snapshot supplies
// the titles, samples and cover availability after remote embedding latency.
export async function compareDocuments(
  db: pg.Pool,
  embeddings: EmbeddingProvider,
  origin: string,
  space: number,
  hash: string,
  options: Options,
) {
  const terms = questionTerms(options.question);
  const discoveryTerms = options.topic
    ? [options.topic]
    : options.fileIds || options.folderId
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
  if (pythonNames.some(name=>topics.has(name))) pythonNames.forEach(name=>topics.add(name));
  if (topics.has('역사') || topics.has('history'))
    ['역사','history','한국사','현대사','근현대사','세계사'].forEach(name=>topics.add(name));
  if (topics.has('한국사'))
    ['한국현대사','한국근현대사'].forEach(name=>topics.add(name));
  const [vector] = await embeddings.embed([options.question], {
    space,
    purpose: 'mcp',
  });
  const {
    rows: [page],
  } = await db.query(
    tree +
      `,
    permitted AS (${tokenAccess('$5')}),
    scoped AS MATERIALIZED (
      SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.cn_ver_no AS revision
      FROM tree a
      WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub)$'
        AND ($3::uuid IS NULL OR $3=ANY(a.ids))
        AND ($4::uuid[] IS NULL OR a.artcl_idntfr=ANY($4))
    ), scores AS MATERIALIZED (
      SELECT f.id,i.sctn_sn,p->>'unit' AS unit,p->>'start' AS start_pos,cosine.sim
      FROM scoped f JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
      JOIN doc_sctn_idx i USING(artcl_idntfr)
      CROSS JOIN LATERAL (SELECT t.srch_sctn_list->i.sctn_sn AS p) source
      CROSS JOIN LATERAL (SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0) AS sim
        FROM unnest(i.emb_vctr,$2::real[]) v(x,y)) cosine
      WHERE t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready' AND t.idx_mdl_nm=$9
        AND cardinality(i.emb_vctr)=cardinality($2::real[]) AND cosine.sim IS NOT NULL
    ), sections AS (
      SELECT id,unit,start_pos,max(sim) AS strongest
      FROM scores WHERE cardinality($6::text[])>0 GROUP BY 1,2,3
    ), thematic AS (
      SELECT id,avg(strongest) AS strength FROM (
        SELECT *,row_number() OVER(PARTITION BY id ORDER BY strongest DESC) AS position
        FROM sections WHERE strongest>=0.42
      ) hits WHERE position<=3 GROUP BY id HAVING count(*)>=2
    ), candidates AS MATERIALIZED (
      SELECT a.*,matched.rank,theme.strength
      FROM scoped a LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=a.id
      LEFT JOIN thematic theme ON theme.id=a.id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN cardinality($6::text[])=0 THEN 4
        WHEN EXISTS (SELECT FROM unnest($6::text[]) term WHERE
          strpos(lower(normalize(concat_ws(' ',a.name,t.src_sctn_list->0->>'documentTitle'),NFC)),term)>0) THEN 0
        WHEN EXISTS (SELECT FROM jsonb_array_elements(t.src_sctn_list) s,unnest($6::text[]) term WHERE
          strpos(lower(normalize(concat_ws(' ',s->>'chapterTitle',s->>'tocPath',s->>'documentOutline'),NFC)),term)>0) THEN 1
        WHEN EXISTS (SELECT FROM jsonb_array_elements(t.src_sctn_list) s,unnest($6::text[]) term WHERE
          strpos(lower(normalize(s->>'text',NFC)),term)>0) THEN 2
        WHEN theme.strength IS NOT NULL THEN 3 ELSE 4 END AS rank) matched
      WHERE cardinality($6::text[])=0 OR matched.rank<4 OR $4 IS NOT NULL
    ), selected AS (
      SELECT * FROM candidates ORDER BY least(rank,2),strength DESC NULLS LAST,rank,name,id LIMIT $7 OFFSET $8
    ), books AS (
      SELECT f.*,t.idx_stts_cd,t.prcs_stts_cd,t.idx_mdl_nm,
        coalesce(jsonb_array_length(t.src_sctn_list),0) AS segments,
        t.src_sctn_list->0->>'author' AS author,t.src_sctn_list->0->>'documentTitle' AS title,
        ARRAY(SELECT DISTINCT ON ((s->>'start')::int)
          json_build_object('label',left(coalesce(nullif(array_to_string(ARRAY(
            SELECT jsonb_array_elements_text(s->'tocPath')
          ),' › '),''),s->>'chapterTitle','구간 '||(s->>'start')),160),'segment',(ord-1)::int)
          FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY parts(s,ord)
          WHERE s->>'unit'='chapter' AND coalesce(s->>'titleSource','legacy')<>'section'
            AND coalesce(s->>'chapterTitle','') !~* '^part[0-9]+$'
          ORDER BY (s->>'start')::int,ord LIMIT 8) AS contents,
        ARRAY(SELECT json_build_object('label',item->>'label','segment',anchor.segment,'page',item->>'page')
          FROM jsonb_array_elements(t.src_sctn_list->0->'documentOutline') WITH ORDINALITY outline(item,ord)
          LEFT JOIN LATERAL (SELECT (n-1)::int AS segment
            FROM jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY parts(s,n)
            WHERE s->>'unit'='page' AND s->>'start'=item->>'page' ORDER BY n LIMIT 1) anchor ON true
          ORDER BY ord LIMIT 8) AS outline,
        t.thmb_img IS NOT NULL AS cover,
        ARRAY(SELECT passage FROM (
          SELECT DISTINCT ON (p->>'unit',p->>'start') p AS passage,
            coalesce(0.7*sim + 0.3*lex/nullif(cardinality($10::text[]),0),sim) AS rank,i.sctn_sn
          FROM scores i
          CROSS JOIN LATERAL (SELECT t.srch_sctn_list->i.sctn_sn AS p) source
          CROSS JOIN LATERAL (SELECT count(*)::float8 AS lex FROM unnest($10::text[]) term
            WHERE strpos(lower(normalize(p->>'text',NFC)),term)>0) keywords
          WHERE i.id=f.id
          ORDER BY p->>'unit',p->>'start',rank DESC,i.sctn_sn
        ) diverse ORDER BY rank DESC,sctn_sn LIMIT 3) AS samples
      FROM selected f LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
    ) SELECT (SELECT count(*)::int FROM candidates) AS total,
      coalesce((SELECT json_agg(books ORDER BY least(rank,2),strength DESC NULLS LAST,rank,name,id) FROM books),'[]') AS books`,
    [
      space,
      vector,
      options.folderId ?? null,
      options.fileIds ?? null,
      hash,
      [...topics],
      options.limit,
      options.offset,
      embeddings.model,
      terms,
    ],
  );

  const books = page.books.map(
    (book: {
      id: string;
      name: string;
      revision: number;
      cover: boolean;
      rank: number;
      contents: { label: string; segment: number }[];
      outline: { label: string; segment: number | null; page: string }[];
      title: string | null;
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
      const evidence = book.samples.map((s) => {
        const chars = Array.from(s.text).slice(0, 320);
        return {
          text: chars.join(''),
          location:
            s.unit === 'chapter' ? epubSourceLabel(s) : s.start + '페이지',
          previewUrl: readerLink(
            origin,
            book.id,
            s.segment,
            s.offset,
            chars.length,
            book.revision,
          ),
        };
      });
      return {
        fileId: book.id,
        revision: book.revision,
        name: book.name,
        title: book.title || book.name,
        author: book.author,
        contents: [...book.contents, ...book.outline].map(
          (entry) => entry.label,
        ),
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
        evidence,
        totalSegments: book.segments,
        coverage: evidence.length ? 'sampled' : 'no_evidence',
        extractionStatus: book.prcs_stts_cd,
        indexStatus:
          book.idx_stts_cd === 'ready' && book.idx_mdl_nm !== embeddings.model
            ? 'different_model'
            : book.idx_stts_cd,
        readMore: { fileId: book.id, offset: 0 },
        previewUrl: readerLink(origin, book.id),
      };
    },
  );
  return {
    books,
    totalCandidates: page.total,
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
) {
  const url = new URL(
    segment === undefined
      ? '/'
      : previewLink(origin, fileId, segment, offset, length, revision),
    origin,
  );
  url.searchParams.set('file', fileId);
  url.searchParams.set('read', '1');
  return url.href;
}

export async function comparisonCovers(
  db: pg.Pool,
  space: number,
  hash: string,
  items: { fileId: string; revision: number }[],
) {
  const { rows } = await db.query(
    tree +
      `,
    permitted AS (${tokenAccess('$4')})
    SELECT a.artcl_idntfr AS id,encode(t.thmb_img,'base64') AS cover
    FROM tree a JOIN unnest($2::uuid[],$3::int[]) requested(id,rev)
      ON a.artcl_idntfr=requested.id AND a.cn_ver_no=requested.rev
    LEFT JOIN doc_artcl_txt t USING (artcl_idntfr)
    WHERE a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub)$'
      AND EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)`,
    [space, items.map((x) => x.fileId), items.map((x) => x.revision), hash],
  );
  return Object.fromEntries(
    rows.map((row) => [row.id, row.cover?.replace(/\s/g, '') ?? null]),
  );
}

export function comparisonTable(
  result: Awaited<ReturnType<typeof compareDocuments>>,
) {
  const cell = (s: string) =>
    s
      .replace(/[\r\n]+/g, ' ')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/[\\|[\]*_`]/g, '\\$&');
  const lines = [
    '| 도서 | 대표 근거 | 출처 | 확인 범위 |',
    '|---|---|---|---|',
  ];
  for (const book of result.books) {
    const hit = book.evidence[0];
    lines.push(
      '| ' +
        cell(book.title) +
        ' | ' +
        cell(hit?.text ?? '확인된 근거 없음') +
        ' | ' +
        (hit
          ? '[' + cell(hit.location) + '](' + hit.previewUrl + ')'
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
