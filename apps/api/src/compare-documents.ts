import type pg from 'pg';
import type { EmbeddingProvider } from './embeddings.js';
import { tree } from './drive-reads.js';
import { previewLink, questionTerms, tokenAccess } from './evidence-search.js';
import { epubSourceLabel } from './passages.js';

type Options = {
  question: string;
  topic?: string;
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
    candidates AS MATERIALIZED (
      SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.cn_ver_no AS revision
      FROM tree a LEFT JOIN doc_artcl_txt t USING (artcl_idntfr)
      WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub)$'
        AND ($3::uuid IS NULL OR $3=ANY(a.ids))
        AND ($4::uuid[] IS NULL OR a.artcl_idntfr=ANY($4))
        AND ($6::text IS NULL OR strpos(lower(normalize(a.artcl_nm,NFC)),$6)>0 OR EXISTS (
          SELECT FROM jsonb_array_elements(t.src_sctn_list) s
          WHERE strpos(lower(normalize(concat_ws(' ',s->>'documentTitle',s->>'chapterTitle',s->>'text'),NFC)),$6)>0))
    ), selected AS (
      SELECT * FROM candidates ORDER BY name,id LIMIT $7 OFFSET $8
    ), books AS (
      SELECT f.*,t.idx_stts_cd,t.prcs_stts_cd,t.idx_mdl_nm,
        coalesce(jsonb_array_length(t.src_sctn_list),0) AS segments,
        t.src_sctn_list->0->>'author' AS author,t.src_sctn_list->0->>'documentTitle' AS title,
        ARRAY(SELECT DISTINCT ON ((s->>'start')::int) left(s->>'chapterTitle',160)
          FROM jsonb_array_elements(t.src_sctn_list) s WHERE s->>'unit'='chapter'
          ORDER BY (s->>'start')::int LIMIT 8) AS contents,
        t.thmb_img IS NOT NULL AS cover,
        ARRAY(SELECT passage FROM (
          SELECT DISTINCT ON (p->>'unit',p->>'start') p AS passage,
            coalesce(0.7*sim + 0.3*lex/nullif(cardinality($10::text[]),0),sim) AS rank,i.sctn_sn
          FROM doc_sctn_idx i
          CROSS JOIN LATERAL (SELECT t.srch_sctn_list->i.sctn_sn AS p) source
          CROSS JOIN LATERAL (SELECT sum(x::float8*y)/nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0) AS sim
            FROM unnest(i.emb_vctr,$2::real[]) v(x,y)) cosine
          CROSS JOIN LATERAL (SELECT count(*)::float8 AS lex FROM unnest($10::text[]) term
            WHERE strpos(lower(normalize(p->>'text',NFC)),term)>0) keywords
          WHERE i.artcl_idntfr=f.id AND t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready'
            AND t.idx_mdl_nm=$9 AND cardinality(i.emb_vctr)=cardinality($2::real[]) AND sim IS NOT NULL
          ORDER BY p->>'unit',p->>'start',rank DESC,i.sctn_sn
        ) diverse ORDER BY rank DESC,sctn_sn LIMIT 3) AS samples
      FROM selected f LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
    ) SELECT (SELECT count(*)::int FROM candidates) AS total,
      coalesce((SELECT json_agg(books ORDER BY name,id) FROM books),'[]') AS books`,
    [
      space,
      vector,
      options.folderId ?? null,
      options.fileIds ?? null,
      hash,
      options.topic?.normalize('NFC').toLowerCase() ?? null,
      options.limit,
      options.offset,
      embeddings.model,
      questionTerms(options.question),
    ],
  );

  const books = page.books.map(
    (book: {
      id: string;
      name: string;
      revision: number;
      cover: boolean;
      contents: string[];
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
          previewUrl: previewLink(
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
        title:book.title||book.name,
        author: book.author,
        contents: book.contents,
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
        previewUrl: previewLink(origin, book.id, 0, 0, 0, book.revision),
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
