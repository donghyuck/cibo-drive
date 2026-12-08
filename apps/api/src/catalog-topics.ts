import { keywordTitle } from './catalog-keywords.js';
import type { Segment } from './passages.js';

const english = (pattern: string) => `(^|[^a-z0-9])(${pattern})([^a-z0-9]|$)`;
const rules = [
  {label:'AI 신뢰·안전',title:`ai[[:space:]]*(신뢰|안전)|trust and safety|${english('ai safety|ai trust')}`,body:`ai[[:space:]]*(신뢰|안전)|ai 위험|${english('ai safety|ai risk management|trust and safety')}`},
  {label:'AI 마케팅',title:`ai[[:space:]]*(마케팅|마케터)|${english('ai marketing|marketing with ai')}`,body:`ai[[:space:]]*마케팅|${english('ai marketing|marketing with ai')}`},
  {label:'AI 산업·정책',title:`ai[[:space:]]*(패권|산업|정책|규제)|인공지능[[:space:]]*(정책|규제)|${english('ai policy|ai regulation|ai industry')}`,body:`ai[[:space:]]*(패권|산업|정책|규제)|인공지능[[:space:]]*규제|${english('ai policy|ai regulation|ai industry')}`},
  {label:'기술 인물·기업가',title:`(ai 리더|기술 기업가|창업가|창업자).{0,28}이야기|기술 기업가의 자서전|${english('tech founder biographies|technology entrepreneur biographies')}`,body:`기업가의 생애|창업자의 생애|기술 기업가의 자서전|${english('technology entrepreneur biography|tech founder memoir')}`},
  {label:'AI 활용',title:`ai[[:space:]]*시대[[:space:]]*생존[[:space:]]*전략|ai[[:space:]]*활용(법| 가이드| 입문)|${english('using ai at work|practical ai for work')}`,body:`업무에서[[:space:]]*ai 활용|일상에서[[:space:]]*ai 활용|${english('using ai at work|ai for office work')}`},
  {label:'AI 에이전트',title:`ai 에이전트|에이전틱|${english('ai agents?|agentic (ai|systems?)|multiagent systems?')}`,body:`ai 에이전트|에이전틱 ai|${english('ai agents?|agentic ai|multiagent systems?')}`},
  {label:'파이썬',title:`파이썬|${english('python')}`,body:`파이썬[[:space:]]*(프로그래밍|기초|입문|프로젝트|언어)|${english('python (programming|tutorials?|language)|programming in python')}`},
  {label:'AI 엔지니어링',title:`ai[[:space:]]*엔지니어링|${english('ai engineering|ai engineers? handbook|spring ai|llm engineering')}`,body:`ai[[:space:]]*엔지니어링|${english('ai engineering|llm engineering|production llm systems?')}`},
  {label:'쿠버네티스',title:`쿠버네티스|${english('kubernetes')}`,body:`쿠버네티스[[:space:]]*(클러스터|배포|운영)|${english('kubernetes (clusters?|deployments?|administration)')}`},
  {label:'데이터 시스템',title:`데이터 시스템|분산 데이터|${english('data-intensive applications|distributed data systems?')}`,body:`분산 데이터 시스템|데이터 시스템 설계|${english('distributed data systems?|data-intensive applications')}`},
  {label:'소프트웨어 아키텍처',title:`소프트웨어 아키텍처|${english('software architecture')}`,body:`소프트웨어 아키텍처|아키텍처 패턴|${english('software architecture|architectural patterns?')}`},
  {label:'개발 실무',title:`개발[[:space:]]*실무|실무 소프트웨어 개발|${english('practical software development|professional software development')}`,body:`개발팀의 작업 방식|개발 실무|디버깅 절차|${english('software development practices|development teams|debugging techniques|code reviews?')}`},
  {label:'API',title:`응용 프로그래밍 인터페이스|${english('api|rest apis?')}`,body:`응용 프로그래밍 인터페이스|api[[:space:]]*(설계|문서|요청)|${english('api (design|requests?|endpoints?)|rest apis?')}`},
  {label:'정보보안',title:`정보 보안|정보보안|사이버 보안|보안 설계|${english('cybersecurity|information security|application security')}`,body:`정보 보안|정보보안|사이버 보안|보안 취약점|침해 사고|${english('cybersecurity|information security|security vulnerabilit(y|ies)')}`},
  {label:'배포·운영',title:`배포|운영 (매뉴얼|절차|지침)|${english('deployment|devops|site reliability')}`,body:`배포 절차|운영 절차|운영 서버|${english('deployment pipelines?|production deployments?|devops')}`},
  {label:'백업·복구',title:`백업|재해 복구|복구 (기준|절차)|${english('backup|disaster recovery')}`,body:`백업|장애 복구|재해 복구|원본에서.{0,80}복구|${english('data backups?|backup (files?|plans?)|disaster recovery')}`},
  {label:'문학·예술 비평',title:`비평|평론|${english('literary criticism|art criticism')}`,body:`문학[[:space:]]*(비평|평론)|예술[[:space:]]*(비평|평론)|${english('literary criticism|art criticism')}`},
  {label:'역사',title:`한국사|세계사|현대사|근현대사|(한국|세계|동양|서양|일본|중국|유럽|미국)의?[[:space:]]*역사|${english('korean history|world history|ancient history|medieval history|modern history|history of (korea|china|japan|europe|america)')}`,body:`한국사|세계사|근현대사|조선 시대|고려 시대|세계대전|역사적 변천|${english('korean history|world history|ancient history|medieval history|world war (i|ii|one|two)')}`},
  {label:'교육',title:`교육|교수법|교육과정|${english('education|pedagogy|curricul(um|a)|instructional design')}`,body:`교육과정|교수법|학교[[:space:]]*교육|수업[[:space:]]*(설계|운영)|${english('pedagogy|curricul(um|a)|instructional design|classroom teaching')}`},
  {label:'데이터베이스',title:`데이터베이스|${english('databases?|postgres(ql)?')}`,body:`데이터베이스|${english('relational databases?|sql queries|database systems?|postgres(ql)?')}`},
  {label:'소프트웨어 설계',title:`소프트웨어 설계|시스템 설계|${english('software design|system design')}`,body:`소프트웨어 설계|시스템 설계|${english('software design|design patterns?|system design')}`},
  {label:'데이터 분석',title:`데이터[[:space:]]*(분석|시각화)|${english('data (analysis|analytics|visualization)')}`,body:`데이터[[:space:]]*(분석|시각화)|통계 분석|${english('data (analysis|analytics|visualization)|statistical analysis')}`},
  {label:'인수시험',title:`인수시험|인수 시험|${english('acceptance test(ing|s)?')}`,body:`인수시험|인수 시험|${english('acceptance test(ing|s)?')}`,shortHeading:true},
  {label:'AI',title:`인공지능|생성형|${english('ai|llm|machine learning|deep learning')}`,body:`인공지능|생성형 ai|대규모 언어 모델|${english('ai|llm|large language models?')}`},
] as const;

export const documentTopicLabels = rules.map(rule=>rule.label);

const javascriptPattern = (pattern: string) => pattern.replaceAll('[[:space:]]','\\s');
const matchers = rules.map(rule=>({
  rule,
  title: new RegExp(javascriptPattern(rule.title),'u'),
  body: new RegExp(javascriptPattern(rule.body),'giu'),
  opening: 'shortHeading' in rule ? new RegExp(`^(?:#+\\s+)?(?:${javascriptPattern(rule.body)})`,'iu') : undefined,
}));

export function qualifiedTopics(filename: string, parts: Segment[], samples: string[], book: boolean) {
  const title = keywordTitle(filename).toLowerCase();
  return matchers.flatMap(({rule,title:titlePattern,body,opening})=>{
    if (titlePattern.test(title)) return [rule.label];
    const locations = new Set<string>();
    let occurrences = 0;
    samples.forEach((sample,index)=>{
      const matches = [...sample.matchAll(body)];
      if (!matches.length) return;
      const part = parts[index];
      occurrences += matches.length;
      locations.add(part.unit+':'+part.start);
    });
    if (locations.size>=2 || (!book && locations.size===1 && occurrences>=2)) return [rule.label];
    // A short standalone acceptance note can state its subject in the opening line.
    if (!book && samples.length===1 && opening?.test(samples[0].trim())) return [rule.label];
    return [];
  });
}

// Both keyword counts and result matching use this expression. Until a file
// is explicitly refreshed, only strong title evidence can qualify its topics.
const subtitleSeparator = '[[:space:]]+[-–—][[:space:]]+|[:：][[:space:]]+';
const javascriptSubtitleSeparator = new RegExp(javascriptPattern(subtitleSeparator),'u');

export function titleBookTopic(filename: string) {
  const title = keywordTitle(filename).toLowerCase();
  const mainTitle = title.split(javascriptSubtitleSeparator,1)[0];
  const mainMatch = matchers.find(matcher=>matcher.title.test(mainTitle));
  const titleMatch = mainMatch ?? matchers.find(matcher=>matcher.title.test(title));
  return titleMatch?.rule.label;
}

// A specific subject in the title is stronger evidence of the book's purpose
// than an incidental narrative in a case study or founder biography.
export function technicalTitleTopic(filename: string) {
  const label = titleBookTopic(filename);
  if (!label || ['AI','역사','교육','문학·예술 비평'].includes(label)) return undefined;
  return label;
}

const literal = (text: string) => "'" + text.replaceAll("'","''") + "'";
const titleRules = rules.map((rule,order)=>`(${literal(rule.label)},${literal(rule.title)},${order})`).join(',');
export function browseTopicsSql(file: string, text = 't') {
  const stored = `(${text}.catalog_json->'browseTopics')`;
  const title = `regexp_replace(lower(normalize(${file}.artcl_nm,NFC)), '\\([^)]*\\)|\\[[^]]*\\]', ' ', 'g')`;
  const mainTitle = `(regexp_split_to_array(${title}, ${literal(subtitleSeparator)}))[1]`;
  const book = `(lower(${file}.artcl_nm) LIKE '%.epub'
    OR coalesce(${file}.manual_doc_type,${text}.catalog_json->>'type','')='book')`;
  return `CASE WHEN jsonb_typeof(${stored})='array' THEN ${stored} ELSE
    coalesce((SELECT jsonb_agg(chosen.label) FROM (
      SELECT rule.label FROM (VALUES ${titleRules}) AS rule(label,pattern,priority)
      WHERE ${title} ~ rule.pattern
      ORDER BY CASE WHEN ${mainTitle} ~ rule.pattern THEN 0 ELSE 1 END,rule.priority
      LIMIT CASE WHEN ${book} THEN 1 ELSE NULL END
    ) chosen),'[]'::jsonb) END`;
}

const relatedRules = rules.filter(rule=>rule.label!=='AI')
  .map(rule=>`(${literal(rule.label)},${literal(rule.body)})`).join(',');

// Old catalog labels were based on loose token matches. Only reuse a legacy
// label as a secondary topic when two distinct sampled locations support it.
export function relationTopicsSql(file: string, text='t', includeBrowse=true) {
  const json = `${text}.catalog_json`;
  const terms = `CASE WHEN jsonb_typeof(${json}->'topics')='array' THEN ${json}->'topics' ELSE '[]'::jsonb END`;
  return `${includeBrowse ? browseTopicsSql(file,text)+" || " : ''}(CASE
    WHEN jsonb_typeof(${json}->'browseTopics')='array' THEN ${terms}
    ELSE coalesce((
      WITH samples AS MATERIALIZED (
        SELECT part->>'unit' AS unit,part->>'start' AS location,
          lower(normalize(left(part->>'text',6000),NFC)) AS body
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${json}->'extracts')='array'
          THEN ${json}->'extracts' ELSE '[]'::jsonb END) AS excerpt(part)
        WHERE coalesce(part->>'chapterTitle','') !~* '^(목차|차례|판권|참고문헌|contents|copyright|bibliography|references)[[:space:]:]*$'
        LIMIT 3
      )
      SELECT jsonb_agg(rule.label) FROM (VALUES ${relatedRules}) AS rule(label,pattern)
      WHERE (${terms}) ? rule.label
        AND (SELECT count(DISTINCT (s.unit,s.location)) FROM samples s
          WHERE s.location IS NOT NULL AND s.body ~ rule.pattern)>=2
    ),'[]'::jsonb) END)`;
}
