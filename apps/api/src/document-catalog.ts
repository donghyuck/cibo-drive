import { corroboratesWork, matchesEdition, relatedBook, nonfictionClass, supportedSubjects, type IsbnLookup } from './isbn-enrichment.js';
import { chapterConceptPattern, chapterConcepts } from './chapter-concepts.js';
import { keywordTitle } from './catalog-keywords.js';
import type pg from 'pg';
import type { CatalogTopicModel, VerifiedTopic } from './catalog-topic-model.js';
import { isbnSectionPattern, bibliographyConceptPattern, catalogAttribution, catalogExcerpt, bookKeywordEvidence, editionIsbn, type CatalogPart } from './catalog-bibliography.js';
import { recordUsage } from './embedding-usage.js';
import { HttpError, transaction } from './drive-db.js';
import { extractKeywords, keywordSampleIndices, keywordText } from './catalog-keywords.js';
import { titleBookTopic, technicalTitleTopic, qualifiedTopics } from './catalog-topics.js';
import { literarySampleLimit, literaryTopicLabels, literaryTopics } from './literary-topics.js';
import type { EmbeddedBibliography, Segment } from './passages.js';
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
  return `(${param}::text IS NULL OR ((${currentCatalog(file,text)})->'keywordKeys') ? ${param}::text OR ((${currentCatalog(file,text)})->'keywordAliases') ? ${param}::text)`;
}

// Match literal phrases. Short ASCII words like AI should not match inside a different word.
function hasTerm(text: string,term: string) {
  if (!/^[a-z0-9 .-]+$/u.test(term)) return text.includes(term);
  for (let start=text.indexOf(term);start!==-1;start=text.indexOf(term,start+term.length)) {
    if (!/[a-z0-9]/u.test(text[start-1]??'') && !/[a-z0-9]/u.test(text[start+term.length]??'')) return true;
  }
  return false;
}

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
  keywordParts = samples.map(sample=>sample.part),
  themeParts = keywordParts,
  manualType?: string | null,
  themeSegments?: number[],
) {
  const title = name.normalize('NFC');
  const headings = samples
    .map(({ part }) => part.chapterTitle ?? part.text.slice(0,300).split('\n',1)[0])
    .join('\n')
    .normalize('NFC');
  const plainTitle=normalizeKeyword(title);
  const plainHeadings=normalizeKeyword(headings);
  const sampleText=samples.map(({part})=>part.text.slice(0,6000).normalize('NFC'));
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
  const relevantText = keywordParts.map(keywordText);
  const book = (manualType ?? type)==='book' || /\.epub$/iu.test(name);
  const themes = book && !technicalTitleTopic(name) ? literaryTopics(themeParts) : [];
  const qualified = themes.length ? themes.map(theme=>theme.label) : qualifiedTopics(name,keywordParts,relevantText,book);
  const primary = book && !themes.length ? (titleBookTopic(name) ?? qualified[0]) : undefined;
  const browseTopics = primary ? [primary] : qualified.slice(0,5);
  const labels = primary ? [primary,...qualified.filter(label=>label!==primary && label!=='AI')].slice(0,5) : browseTopics;
  const terms = [...new Set(candidates.flatMap(candidate=>candidate.matched))];
  const keywordLabels = primary ? [primary] : labels;
  const keywords = extractKeywords(name,keywordParts,relevantText,keywordLabels,terms,book,themes.length>0 || !!primary);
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
    browseTopics,
    keywords,
    keywordKeys: keywords.map(normalizeKeyword),
    extracts: snippets.slice(0, 3),
    ...(themeSegments && themes.length ? {topicEvidence:themes.map(({label,matches})=>({
      label,evidence:matches.map(({index,offset,length})=>catalogExcerpt(
        {part:themeParts[index],segment:themeSegments[index]},offset,length)),
    }))} : {}),
    coverage: 'sampled',
  };
}

// Sample the opening and distinct parts of the document without fetching the
// entire extraction. The row lock serializes with re-extraction and replacement.
export async function catalogNext(
  db: pg.Pool, topicModel?: CatalogTopicModel, signal?: AbortSignal,
  readBibliography?: (key: string, storageId: number, format: 'epub'|'pdf', tx: pg.PoolClient) => Promise<EmbeddedBibliography>,
  lookup?: IsbnLookup,
) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } =
      await client.query(`SELECT t.artcl_idntfr AS id,a.cn_ver_no AS revision,a.artcl_nm AS name,a.manual_doc_type AS manual_type,a.doc_space_idntfr AS space,t.catalog_req_yn AS requested,
      jsonb_array_length(t.src_sctn_list) AS segments,a.s3_objt_key AS key,a.storage_id,
      CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json->'embeddedBibliography' END AS cached_bibliography,
      CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json->>'isbnParserVersion' END AS isbn_version,
      CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN coalesce(t.catalog_json->'bibliography'->'external', t.catalog_json->'bibliography'->'workSource') END AS previous_external
      FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
      WHERE a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND t.prcs_stts_cd='ready'
        AND (t.catalog_req_yn OR (t.catalog_auto_yn AND t.catalog_rev_no IS NULL)) AND t.catalog_fail_rsn IS NULL
      ORDER BY t.catalog_req_yn ASC,a.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`);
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
    const keywordIndices = keywordSampleIndices(job.segments);
    const themeIndices = /\.epub$/iu.test(job.name) ? keywordSampleIndices(job.segments,literarySampleLimit) : keywordIndices;
    const allIndices = [...new Set([...indices,...keywordIndices,...themeIndices])];
    const { rows } = await client.query<{ segment: number; part: Segment }>(
      `SELECT i AS segment,
      src_sctn_list->i AS part FROM doc_artcl_txt, unnest($2::integer[]) AS i
      WHERE artcl_idntfr=$1 ORDER BY array_position($2::integer[],i)`,
      [job.id, allIndices],
    );
    const definitions = await listCatalogTypes(client);
    let result: ReturnType<typeof deriveCatalog> & {topicEvidence?: VerifiedTopic[]; topicModelOutcome?: string};
    try {
      if (!rows.length) throw new Error('Empty extraction');
      const parts = new Map(rows.map(row=>[row.segment,row]));
      const sampled = indices.flatMap(index=>parts.has(index) ? [parts.get(index)!] : []);
      const keywordParts = keywordIndices.flatMap(index=>parts.get(index)?.part ?? []);
      const themeParts = themeIndices.flatMap(index=>parts.get(index)?.part ?? []);
      result = deriveCatalog(job.name,sampled,definitions,keywordParts,themeParts,job.manual_type,
        themeIndices.filter(index=>parts.has(index)));
    } catch {
      await client.query(
        'UPDATE doc_artcl_txt SET catalog_req_yn=false,catalog_fail_rsn=$2 WHERE artcl_idntfr=$1',
        [job.id, '추출된 본문을 읽을 수 없습니다.'],
      );
      return true;
    }
    if (topicModel && job.requested && !signal?.aborted) {
      const book = (job.manual_type ?? result.type)==='book' || /\.epub$/iu.test(job.name);
      const analysis = await topicModel(rows,book,signal);
      result.topicModelOutcome = analysis.outcome;
      if (analysis.usage.length) {
        await client.query('SAVEPOINT topic_usage');
        try {
          for (const event of analysis.usage) await recordUsage(client,{...event,space:job.space});
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT topic_usage');
          console.error('Topic model usage could not be recorded');
        }
        await client.query('RELEASE SAVEPOINT topic_usage');
      }
      const titleTopic = book && technicalTitleTopic(job.name);
      const verified = titleTopic ? analysis.topics.filter(topic=>!literaryTopicLabels.includes(topic.label)) : analysis.topics;
      if (verified.length) {
        const labels = [...new Set([...(titleTopic ? [titleTopic] : []),...verified.map(topic=>topic.label)])];
        result = {...result,topics:labels,browseTopics:labels,keywords:labels,
          keywordKeys:labels.map(normalizeKeyword),topicEvidence:verified};
      }
    }
    let bibliographyError: string | null = null;
    if (/\.(epub|pdf)$/iu.test(job.name)) {
      const format = /\.epub$/iu.test(job.name) ? 'epub' : 'pdf';
      const {rows: relevant} = await client.query<CatalogPart>(`
        SELECT (entry.position-1)::int AS segment,entry.part
        FROM doc_artcl_txt t
        CROSS JOIN LATERAL jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS entry(part,position)
        WHERE t.artcl_idntfr=$1 AND entry.part->>'text' ~* $2
        ORDER BY (entry.part->>'text' ~* $3 AND (entry.position <= 16 OR entry.position > jsonb_array_length(t.src_sctn_list)-12
          OR entry.part->>'chapterTitle' ~* '판권|copyright|imprint')) DESC NULLS LAST,
          (entry.part->>'text' ~* $3) DESC,entry.position LIMIT 48`,[job.id, isbnSectionPattern+'|'+bibliographyConceptPattern,isbnSectionPattern]);
      let embedded = job.cached_bibliography ?? rows[0]?.part.epubMetadata;
      const initialIsbn = editionIsbn(relevant,format,embedded?.isbns,embedded?.isbnCandidates);
      let packageChecked = job.isbn_version==='2';
      const legacyPackage = format==='epub' && embedded!=null && !packageChecked;
      if (job.requested && (legacyPackage || (!initialIsbn.isbn && embedded==null)) && readBibliography && !signal?.aborted) {
        try {
          embedded = await readBibliography(job.key,job.storage_id,format,client);
          packageChecked = true;
        } catch {
          bibliographyError = '원본 서지 정보를 읽지 못했습니다. 다시 시도하세요.';
        }
      }
      const isbn = editionIsbn(relevant,format,embedded?.isbns,embedded?.isbnCandidates);
      const concepts: VerifiedTopic[] = format === 'epub' || (job.manual_type ?? result.type) === 'book'
        ? bookKeywordEvidence(relevant) : [];
      const chapters = format === 'epub' ? await client.query<CatalogPart>(`
        WITH headings AS (
          SELECT ord::int-1 AS idx FROM doc_artcl_txt t,
            jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS e(part,ord)
          WHERE t.artcl_idntfr=$1 AND part->>'chapterTitle' ~ $2 ORDER BY ord LIMIT 64
        ), positions AS (
          SELECT DISTINCT idx + delta AS i FROM headings CROSS JOIN generate_series(0,3) delta
        )
        SELECT i AS segment, t.src_sctn_list->i AS part FROM positions, doc_artcl_txt t
        WHERE t.artcl_idntfr=$1 AND i < jsonb_array_length(t.src_sctn_list) ORDER BY i`,
        [job.id,chapterConceptPattern]) : {rows:[]};
      const supported = chapterConcepts(chapters.rows,keywordTitle(job.name));
      // A pattern across several chapters distinguishes an explanatory book
      // from a work that mentions a single scientific idea.
      const structured = supported.length >= 3 ? supported : [];
      concepts.unshift(...structured);
      const attribution = catalogAttribution(rows,relevant,embedded?.publisher);
      const title = attribution.title || keywordTitle(job.name);
      const identifier = isbn.isbn ?? (isbn.candidates.length === 1 ? isbn.candidates[0] : null);
      let external = null;
      let relatedEdition = null;
      let workSource = null;
      if (lookup && identifier && !signal?.aborted) {
        const {rows:[setting]} = await client.query('SELECT enabled FROM catalog_isbn_setting WHERE singleton');
        if (setting.enabled) {
          const previous = job.previous_external;
          const record = await lookup(identifier,client,signal) ?? (previous?.isbn === identifier ? previous : null);
          if (record?.isbn === identifier && matchesEdition(record,title,attribution.author,Boolean(isbn.isbn),format)) {
            external = record;
            const category = nonfictionClass(record.kdc);
            if (category) {
              const isSubject = (label:string) => !literaryTopicLabels.includes(label);
              result.keywords = result.keywords.filter(isSubject);
              result.topics = [...new Set([...result.topics.filter(isSubject),category])];
              result.browseTopics = [...new Set([...result.browseTopics.filter(isSubject),category])];
              result.topicEvidence = result.topicEvidence?.filter(topic=>isSubject(topic.label));
            }
            const supported = supportedSubjects(record.subjects,rows);
            concepts.push(...supported.filter(subject=>!concepts.some(topic=>normalizeKeyword(topic.label)===normalizeKeyword(subject.label))));
          } else if (record?.isbn === identifier) {
            const opening = await client.query<CatalogPart>(`
              SELECT i AS segment,src_sctn_list->i AS part FROM doc_artcl_txt,
                generate_series(0,least(jsonb_array_length(src_sctn_list),12)-1) i WHERE artcl_idntfr=$1`,[job.id]);
            if (corroboratesWork(record,opening.rows,relevant,attribution.author,format)) {
              workSource = record;
            } else if (relatedBook(record,title,attribution.author)) {
              relatedEdition = {isbn:record.isbn,provider:record.provider,url:record.url};
            }
          }
        }
      }
      const conceptLabels = concepts.map(topic=>topic.label);
      const keywords = [...new Map([...conceptLabels,...(structured.length ? [] : result.keywords)]
        .map(label=>[normalizeKeyword(label),label])).values()].slice(0,8);
      const topicEvidence = [...concepts,...(result.topicEvidence ?? [])
        .filter(topic=>!concepts.some(concept=>concept.label===topic.label))];
      const source = external ?? workSource;
      const publisherSource = !attribution.publisher && source?.publisher
        ? {provider:source.provider,url:source.url} : undefined;
      Object.assign(result,{bibliography:{...isbn,...attribution,
        ...(source ? {titleAliases:source.title !== attribution.title ? [source.title] : [],publisherSource} : {}),
        ...(workSource ? {workSource,publisher:attribution.publisher ?? workSource.publisher} : {}),...(relatedEdition ? {relatedEdition} : {}),...(external ? {
        external,title:attribution.title ?? external.title,author:attribution.author ?? external.author,
        publisher:attribution.publisher ?? external.publisher,isbn:identifier,isbnSource:isbn.isbnSource ?? 'external',
      } : !attribution.title ? {titleCandidate:title || null} : {})},
        isbnParserVersion:packageChecked ? 2 : undefined,embeddedBibliography:embedded,
        keywords,keywordKeys:keywords.map(normalizeKeyword),topicEvidence,
        ...(structured.length ? {chapterConcepts:structured,keywordAliases:[...new Set(structured.flatMap(topic=>[normalizeKeyword(topic.label),...topic.aliases]))]} : {}),
        topics:[...new Set([...conceptLabels,...result.topics])],
        browseTopics:[...new Set([...conceptLabels,...result.browseTopics])].slice(0,5)});
    }
    if (signal?.aborted) return false;
    await client.query(
      'UPDATE doc_artcl_txt SET catalog_json=$2,catalog_rev_no=$3,catalog_req_yn=false,catalog_fail_rsn=$4 WHERE artcl_idntfr=$1',
      [job.id, result, job.revision,bibliographyError],
    );
    return true;
  });
}
