import type pg from 'pg';
import { HttpError, transaction } from './drive-db.js';
import type { Segment } from './passages.js';
import { documentTypeCode, listCatalogTypes, normalizeKeyword, type CatalogTypeDefinition } from './catalog-types.js';

export type DocumentType = string;
export type DocumentFilters = {documentType?: DocumentType; project?: string; keyword?: string};
export function parseDocumentFilters(body: Record<string, unknown> = {}): DocumentFilters {
  const { documentType, project, keyword } = body;
  if (
    documentType !== undefined &&
    (typeof documentType !== 'string' || !documentTypeCode.test(documentType))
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
  if (keyword !== undefined && (typeof keyword !== 'string' || !keyword.trim() ||
    keyword.length > 80 || /[\u0000-\u001f\u007f]/u.test(keyword)))
    throw new HttpError(400,'핵심 키워드를 확인하세요.');
  return {
    keyword: typeof keyword==='string' ? normalizeKeyword(keyword) : undefined,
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
export function currentCatalog(file: string,text = 't') {
  return `CASE WHEN ${text}.catalog_rev_no=${file}.cn_ver_no THEN ${text}.catalog_json END`;
}

export function matchesKeyword(file: string,param: string,text = 't') {
  return `(${param}::text IS NULL OR ((${currentCatalog(file,text)})->'keywordKeys') ? ${param}::text)`;
}

// Match literal phrases. Short ASCII words like AI should not match inside a different word.
function hasTerm(text: string,term: string) {
  if (!/^[a-z0-9 .-]+$/u.test(term)) return text.includes(term);
  for (let start=text.indexOf(term);start!==-1;start=text.indexOf(term,start+term.length)) {
    if (!/[a-z0-9]/u.test(text[start-1]??'') && !/[a-z0-9]/u.test(text[start+term.length]??'')) return true;
  }
  return false;
}

const stopWords = new Set(['그리고','때문에','있습니다','합니다','있다','있는','대한','위한','통해','모든','사용','the','and','with','this','from','for','that','are','was','you','your','epub','pdf','docx']);

function extractKeywords(labels:string[], terms:string[], title:string, headings:string, samples:string[]) {
  const words = new Map<string,{label:string;score:number}>();
  function add(value: string,weight:number) {
    const key=normalizeKeyword(value);
    if (!key || key.length>48 || stopWords.has(key)) return;
    const existing=words.get(key);
    words.set(key,{label:existing?.label??value,score:(existing?.score??0)+weight});
  }
  for (const label of labels) add(label,24);
  for (const term of terms) add(term,16);
  for (const [text,weight] of [[title,4],[headings,3],...samples.map(text=>[text,1] as const)] as const) {
    const tokens=new Set(text.match(/[\p{L}][\p{L}\p{N}-]{1,30}/gu)??[]);
    for (const token of tokens) add(token,weight);
  }
  return [...words.values()].sort((a,b)=>b.score-a.score||a.label.localeCompare(b.label,'ko')).slice(0,8).map(item=>item.label);
}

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
  const chars = Array.from(part.text.slice(leading.length,leading.length+240));
  if (chars.length < 8) return null;
  const excerpt = chars.slice(0, 120).join('').trimEnd();
  return { segment, offset, text: excerpt, unit: part.unit, start: part.start };
}
export function deriveCatalog(
  name: string,
  samples: { segment: number; part: Segment }[],
  definitions: CatalogTypeDefinition[],
) {
  const title = name.normalize('NFC');
  const headings = samples
    .map(({ part }) => part.chapterTitle ?? part.text.slice(0,300).split('\n',1)[0])
    .join('\n')
    .normalize('NFC');
  const plainTitle=normalizeKeyword(title);
  const plainHeadings=normalizeKeyword(headings);
  const sampleText=samples.map(({part})=>part.text.slice(0,6000).normalize('NFC'));
  const body = [title,headings,...sampleText].join('\n');
  const plainBody=normalizeKeyword(sampleText.join('\n'));
  const candidates=definitions.filter(definition=>definition.active&&definition.id!=='unclassified')
    .map(definition=>{
      const matched:string[]=[];
      let strength=0;
      for(const term of definition.terms) {
        const literal=normalizeKeyword(term);
        if (!literal) continue;
        const weight=hasTerm(plainTitle,literal)?4:hasTerm(plainHeadings,literal)?2:hasTerm(plainBody,literal)?1:0;
        if(weight){strength=Math.max(strength,weight);matched.push(term);}
      }
      // Repeated or overlapping terms in one field should not outweigh a title match.
      return {id:definition.id,matched,strength};
    }).filter(candidate=>candidate.strength>0)
    .sort((a,b)=>b.strength-a.strength || b.matched.length-a.matched.length);
  const [winner,next]=candidates;
  const type = winner && (!next || winner.strength!==next.strength || winner.matched.length!==next.matched.length)
    ? winner.id : 'unclassified';
  const labels=topics.filter(([,pattern])=>pattern.test(body)).map(([label])=>label).slice(0,5);
  const keywords=extractKeywords(labels,[...new Set(candidates.flatMap(candidate=>candidate.matched))],title,headings,sampleText);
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
    topics: labels,
    keywords,
    keywordKeys: keywords.map(normalizeKeyword),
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
        AND (t.catalog_req_yn OR (t.catalog_auto_yn AND t.catalog_rev_no IS NULL)) AND t.catalog_fail_rsn IS NULL
      ORDER BY t.catalog_req_yn DESC,a.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`);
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
    const definitions = await listCatalogTypes(client);
    let result: ReturnType<typeof deriveCatalog>;
    try {
      if (!rows.length) throw new Error('Empty extraction');
      result = deriveCatalog(job.name, rows, definitions);
    } catch {
      await client.query(
        'UPDATE doc_artcl_txt SET catalog_req_yn=false,catalog_fail_rsn=$2 WHERE artcl_idntfr=$1',
        [job.id, '추출된 본문을 읽을 수 없습니다.'],
      );
      return true;
    }
    await client.query(
      'UPDATE doc_artcl_txt SET catalog_json=$2,catalog_rev_no=$3,catalog_req_yn=false,catalog_fail_rsn=NULL WHERE artcl_idntfr=$1',
      [job.id, result, job.revision],
    );
    return true;
  });
}
