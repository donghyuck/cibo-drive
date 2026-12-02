import type pg from 'pg';
import { HttpError, transaction } from './drive-db.js';
import type { Segment } from './passages.js';

export const documentTypes = [
  'book',
  'proposal',
  'development',
  'design',
  'specification',
  'test_report',
  'meeting',
  'operations',
  'unclassified',
] as const;
export type DocumentType = (typeof documentTypes)[number];
export function parseDocumentFilters(body: Record<string, unknown> = {}) {
  const { documentType, project } = body;
  if (
    documentType !== undefined &&
    !documentTypes.includes(documentType as DocumentType)
  )
    throw new HttpError(400, '자료 유형을 확인하세요.');
  if (
    project !== undefined &&
    (typeof project !== 'string' ||
      !project.trim() ||
      project.length > 80 ||
      /[\u0000-\u001f\u007f]/u.test(project))
  )
    throw new HttpError(400, '프로젝트 이름을 확인하세요.');
  return {
    documentType: documentType as DocumentType | undefined,
    project:
      typeof project === 'string' ? project.trim().normalize('NFC') : undefined,
  };
}
export function typesForFilter(type?: DocumentType) {
  return type === 'development'
    ? ['development', 'design', 'specification', 'test_report']
    : type
      ? [type]
      : null;
}
export function catalogType(file: string, text = 't') {
  return `coalesce(${file}.manual_doc_type,CASE WHEN ${text}.catalog_rev_no=${file}.cn_ver_no THEN ${text}.catalog_json->>'type' END,
    CASE WHEN lower(${file}.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified')`;
}
const classification: [DocumentType, RegExp][] = [
  ['proposal', /제안서|사업 제안|제안 요청|\bproposal\b|\brfp\b/iu],
  [
    'test_report',
    /시험.{0,8}(?:결과|계획|보고서)|검증.{0,8}(?:결과|보고서)|\btest report\b/iu,
  ],
  ['design', /설계서|아키텍처 명세|시스템 설계|\bdesign document\b/iu],
  [
    'specification',
    /요구사항 명세|요구사항 정의|인터페이스 명세|\bspecification\b/iu,
  ],
  ['meeting', /회의록|회의 기록|\bmeeting minutes\b/iu],
  ['operations', /운영 매뉴얼|운영 절차|운영 지침|운영 점검|\brunbook\b/iu],
  ['development', /개발 산출물|개발 가이드|개발 계획|\bdeveloper guide\b/iu],
  ['book', /전자책|출판사|\bebook\b/iu],
];
const topics: [string, RegExp][] = [
  ['백업·복구', /백업|복구|\bbackup\b|\brecovery\b/iu],
  ['AI', /인공지능|생성형|\bAI\b|\bLLM\b/iu],
  ['파이썬', /파이썬|\bpython\b/iu],
  ['API', /\bAPI\b|인터페이스/iu],
  ['정보보안', /보안|권한|인증|\bsecurity\b/iu],
  ['배포·운영', /배포|운영|\bdeployment\b/iu],
  ['문학·예술 비평', /비평|평론|\bcriticism\b/iu],
  ['역사', /역사|현대사|민주화|\bhistory\b/iu],
  ['교육', /교육|학습|\beducation\b/iu],
  ['데이터베이스', /데이터베이스|\bpostgres(?:ql)?\b|\bdatabase\b/iu],
];
type Snippet = {
  segment: number;
  offset: number;
  text: string;
  unit: Segment['unit'];
  start: number;
};
function representative(part: Segment, segment: number): Snippet | null {
  const leading = part.text.match(/^\s*/u)?.[0] ?? '';
  const offset = Array.from(leading).length;
  const chars = Array.from(part.text.slice(leading.length));
  if (chars.length < 8) return null;
  const excerpt = chars.slice(0, 120).join('').trimEnd();
  return { segment, offset, text: excerpt, unit: part.unit, start: part.start };
}
export function deriveCatalog(
  name: string,
  samples: { segment: number; part: Segment }[],
) {
  const title = name.normalize('NFC');
  const headings = samples
    .map(({ part }) => part.chapterTitle ?? part.text.split('\n')[0])
    .join('\n')
    .normalize('NFC');
  const body =
    title +
    '\n' +
    headings +
    '\n' +
    samples
      .map(({ part }) => part.text)
      .join('\n')
      .normalize('NFC');
  const type =
    classification.find(([, pattern]) => pattern.test(title))?.[0] ??
    (/\.epub$/i.test(title)
      ? 'book'
      : classification.find(([, pattern]) => pattern.test(headings))?.[0]) ??
    'unclassified';
  const seen = new Set<string>();
  const snippets = samples.flatMap(({ part, segment }) => {
    const excerpt = representative(part, segment);
    if (!excerpt) return [];
    const key = part.unit + ':' + part.start;
    if (seen.has(key)) return [];
    seen.add(key);
    return [excerpt];
  });
  return {
    type,
    topics: topics
      .filter(([, pattern]) => pattern.test(body))
      .map(([topic]) => topic)
      .slice(0, 5),
    extracts: snippets.slice(0, 3),
    coverage: 'sampled',
  };
}

// Sample the opening and distinct parts of the document without fetching the
// entire extraction. The row lock serializes with re-extraction and replacement.
export async function catalogNext(db: pg.Pool) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } =
      await client.query(`SELECT t.artcl_idntfr AS id,a.cn_ver_no AS revision,a.artcl_nm AS name,
      jsonb_array_length(t.src_sctn_list) AS segments
      FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
      WHERE a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND t.prcs_stts_cd='ready'
        AND t.catalog_rev_no IS NULL
      ORDER BY a.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`);
    if (!job) return false;
    const indices = [
      ...new Set([
        0,
        Math.floor(job.segments / 3),
        Math.floor((job.segments * 2) / 3),
        1,
        2,
        job.segments - 1,
      ]),
    ].filter((i) => i >= 0 && i < job.segments);
    const { rows } = await client.query<{ segment: number; part: Segment }>(
      `SELECT i AS segment,
      src_sctn_list->i AS part FROM doc_artcl_txt, unnest($2::integer[]) AS i
      WHERE artcl_idntfr=$1 ORDER BY array_position($2::integer[],i)`,
      [job.id, indices],
    );
    const result = deriveCatalog(job.name, rows);
    await client.query(
      'UPDATE doc_artcl_txt SET catalog_json=$2,catalog_rev_no=$3 WHERE artcl_idntfr=$1',
      [job.id, result, job.revision],
    );
    return true;
  });
}
