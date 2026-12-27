import { bookKeywordEvidence, catalogAttribution, editionIsbn } from './catalog-bibliography.js';
import { catalogTopicModel } from './catalog-topic-model.js';
import { deriveCatalog } from './document-catalog.js';
import { keywordText } from './catalog-keywords.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitPassages, type Segment } from './passages.js';

test('preserves page, paragraph, line ranges and EPUB anchor across Unicode splits', () => {
  const segments: Segment[] = [
    {
      unit: 'page',
      start: 5,
      end: 5,
      text: '가'.repeat(600) + '\n\n' + '나'.repeat(700),
    },
    { unit: 'paragraph', start: 12, end: 12, text: '문서 문단' },
    {
      unit: 'line',
      start: 9,
      end: 11,
      text: '첫 줄\n' + '나'.repeat(1000) + '\n끝 줄',
    },
    {
      unit: 'chapter',
      start: 3,
      end: 3,
      chapterTitle: '차례',
      href: 'c.xhtml#x',
      text: '😀'.repeat(801),
    },
  ];
  const result = splitPassages(segments);
  assert.deepEqual(result, splitPassages(segments));
  for (const [index, source] of segments.entries()) {
    const pieces = result.filter((p) => p.segment === index);
    assert.equal(pieces.map((p) => p.text).join(''), source.text);
    for (const p of pieces) {
      const size = Array.from(p.text).length;
      assert.ok(size <= 800);
      assert.equal(
        Array.from(source.text)
          .slice(p.offset, p.offset + size)
          .join(''),
        p.text,
      );
      if (source.unit !== 'line')
        assert.deepEqual(
          { ...p, text: source.text, offset: 0 },
          { ...source, segment: index, offset: 0 },
        );
    }
  }
  assert.equal(result[0].text.length, 602);
  assert.deepEqual(
    result.filter((p) => p.unit === 'line').map((p) => [p.start, p.end]),
    [
      [9, 10],
      [10, 11],
    ],
  );
  assert.deepEqual(splitPassages([]), []);
});

test('catalog keywords favor recurring body terms over title, attribution, and book matter', () => {
  const name = '갈대밭의 관찰자 (J. T. Example) (sample-source.sk, library-source.org).epub';
  const metadata = {author:'J. T. Example',documentTitle:'갈대밭의 관찰자'};
  const filler = '하고, 무슨, 뭐니, 별로, 아무, 하지, 하지만, 가지고, 거기, 기분, 사실, 머리. ';
  const chapters = [
    {title:'작가 소개',text:'번역 번역 번역 소개 소개 후기 翻譯 翻譯 Example Example Example sample-source.sk. 출판사: 출판문화.'},
    {title:'첫날',text:'도시 생활은 빠르게 변한다. 세대 갈등 사이에서 사람들은 연대를 찾는다. 관찰자는 도시 생활을 지켜보았다.'},
    {title:'두 번째 날',text:'세대 갈등을 풀려면 대화가 필요하다. 이곳의 도시 생활은 세대 갈등과 연대라는 주제를 보여준다.'},
    {title:'세 번째 날',text:'도시 생활과 고립을 이야기한다. 세대 갈등은 연대를 요구한다. 전에 나는 관찰자였고 내가 알던 도시도 변했다.'},
  ];
  const samples = chapters.map(({title,text},index)=>({
    segment:index,
    part:{unit:'chapter' as const,start:index+1,end:index+1,chapterTitle:title,text:index===0?text:filler+filler+text,...metadata},
  }));
  const result = deriveCatalog(name,samples,[]);
  assert.ok(result.keywords.includes('도시 생활'),result.keywords.join(', '));
  assert.ok(result.keywords.includes('세대 갈등'),result.keywords.join(', '));
  for (const noise of ['갈대밭의','관찰자','example','번역','소개','후기','翻譯','sample-source','출판문화','하고','무슨','뭐니','별로','아무','하지','하지만','가지고','거기','기분','사실','머리']) {
    assert.ok(!result.keywordKeys.some(key=>key.includes(noise.toLowerCase())),result.keywords.join(', '));
  }
  assert.equal(new Set(result.keywordKeys).size,result.keywordKeys.length);
  assert.ok(!result.keywordKeys.includes('갈등과'));
});

test('book matter alone does not produce filler and operator phrases are retained', () => {
  const front = [{segment:0,part:{unit:'chapter' as const,start:1,end:1,
    chapterTitle:'판권',text:'작가 소개 번역 翻譯 후기 example.org'}}];
  assert.deepEqual(deriveCatalog('빈 자료.epub',front,[]).keywords,[]);
  const source = [{segment:0,part:{unit:'paragraph' as const,start:1,end:1,
    text:'교육 서비스에서 읽는 사람이 접근 절차를 따릅니다.'}}];
  const definition={id:'education_plan',name:'교육 기획',description:'교육 내용',terms:['교육 서비스'],active:true};
  assert.ok(deriveCatalog('교육 서비스.md',source,[definition]).keywords.includes('교육 서비스'));
});

test('literary keywords favor independently supported themes over characters and places', () => {
  const chapter = (start: number,text: string): Segment => ({unit:'chapter',start,end:start,text});
  const chapters = [
    chapter(1,'나는 항구에서 모라를 기다리다가 외로웠다. “같이 있어 줘.” 그는 대답했다. 어른이 되는 일이 두려웠다.'),
    chapter(2,'나는 모라의 편지를 읽고 쓸쓸했다. “항구로 돌아갈까?” 내가 물었다. 어른이 되는 일이 낯설었다.'),
    chapter(3,'나는 모라가 늘 가식적인 말투를 쓴다고 생각했다. “겉치레 때문에 지쳤어.”라고 말했다.'),
    chapter(4,'내가 항구를 지나며 그때 목격한 위선을 떠올렸다. “허세를 버리고 싶어.” 그가 말했다.'),
  ];
  const representative = [{segment: 0,part: chapters[0]}];
  const ordinary = deriveCatalog('비가 오는 항구.epub',representative,[]);
  const catalog = deriveCatalog('비가 오는 항구.epub',representative,[],[chapters[0]],chapters,undefined,[0,1,2,3]);
  for (const label of ['소외와 외로움','청소년기의 성장','위선과 진정성']) {
    assert.ok(catalog.topics.includes(label),JSON.stringify(catalog.topics));
    assert.ok(catalog.keywords.includes(label),JSON.stringify(catalog.keywords));
  }
  assert.ok(!catalog.keywords.includes('모라') && !catalog.keywords.includes('항구'));
  for (const [title,expected] of [['AI 패권 전쟁','AI 산업·정책'],['AI 시대 생존 전략','AI 활용'],
    ['10대를 위한 AI 리더 젠슨황 이야기','기술 인물·기업가'],['AX 터뷸런스 TRUST AND SAFETY','AI 신뢰·안전']]) {
    const technical = deriveCatalog(title+'.epub',representative,[],[chapters[0]],chapters);
    assert.deepEqual(technical.keywords,[expected]);
  }
  assert.deepEqual(catalog.extracts,ordinary.extracts);
  assert.deepEqual(catalog.topicEvidence?.find(topic=>topic.label==='소외와 외로움')?.evidence.map(hit=>hit.segment),[0,1]);
});

test('one literary chapter and non-narrative mentions are insufficient thematic evidence', () => {
  const chapter = (start: number,text: string): Segment => ({unit:'chapter',start,end:start,text});
  const first = chapter(1,'나는 달력 앞에서 말했다. “아무도 나를 모르는 것 같아. 외로웠어.”');
  const duplicatedChapter = chapter(1,'내가 말했다. “오늘은 외롭고 혼자 있고 싶지 않아.”');
  const second = chapter(2,'나는 버스를 탔다. “정류장은 저쪽이야.” 그가 말했다.');
  const split = deriveCatalog('저녁 버스.epub',[{segment:0,part:first}],[],[first,duplicatedChapter,second]);
  assert.ok(!split.topics.includes('소외와 외로움'));

  const guide = [
    chapter(1,'청소년기의 성장 상담 실무안. 외로움과 정체성 항목을 점검하며 참가자가 외로움을 겪으면 상담을 안내한다.'),
    chapter(2,'어른이 되는 과정에 관한 수업 운영 방법. 외로움과 정체성은 상담 신청서 선택 항목이다.'),
  ];
  const nonfiction = deriveCatalog('상담 운영 안내.epub',guide.map((part,segment)=>({part,segment})),[]);
  assert.ok(!nonfiction.topics.includes('소외와 외로움'));
  assert.ok(!nonfiction.topics.includes('청소년기의 성장'));
  const commentary = {...duplicatedChapter,start:3,end:3,chapterTitle:'해설_ 인물 분석'};
  const withCommentary = deriveCatalog('저녁 버스.epub',[{segment:0,part:first}],[],[first,second,commentary]);
  assert.ok(!withCommentary.topics.includes('소외와 외로움'));
});

test('book topics distinguish subject matter from conversation history and incidental examples', () => {
  const pages = [
    {unit:'page' as const,start:1,end:1,text:'The AI tool retains conversation history. A Python example shows how to save message history. 학습 과정에서 캐시를 사용합니다.'},
    {unit:'page' as const,start:2,end:2,text:'AI applications also inspect tool history and commit history. A single Python example uses the same interface.'},
  ];
  const book = deriveCatalog('AI Engineering Field Guide.pdf',pages.map((part,segment)=>({part,segment})),[],pages,pages,'book');
  assert.deepEqual(book.browseTopics,['AI 엔지니어링']);
  for (const incidental of ['역사','교육','파이썬']) assert.ok(!book.browseTopics.includes(incidental));

  const history = deriveCatalog('한국의 역사.epub',[],[]);
  assert.ok(history.browseTopics.includes('역사'));
  const python = deriveCatalog('Python Data Analysis.epub',[],[]);
  assert.deepEqual(python.browseTopics,['파이썬']);
  assert.ok(python.topics.includes('데이터 분석'));
});

test('book browsing uses a specific main title subject and downweights incidental subtitles', () => {
  for (const [title,topic] of [
    ['Modern AI Engineering Basics.epub','AI 엔지니어링'],
    ['Building AI Agents: Case Studies in Business.epub','AI 에이전트'],
    ['AI 시대 생존 전략 - AI 엔지니어가 알려주는 원리.epub','AI 활용'],
    ['청소년을 위한 AI 리더 이야기.epub','기술 인물·기업가'],
    ['AI 패권과 규제.epub','AI 산업·정책'],
    ['데이터센터를 위한 쿠버네티스 배포.epub','쿠버네티스'],
    ['Fundamentals of Software Architecture.epub','소프트웨어 아키텍처'],
  ]) {
    const candidate = deriveCatalog(title,[],[]);
    assert.deepEqual(candidate.browseTopics,[topic],title);
    assert.deepEqual(candidate.keywords,[topic],title);
  }
  const generic = deriveCatalog('A Programmer’s Notebook.epub',[],[]);
  assert.deepEqual(generic.browseTopics,[]);
});

test('topic model checks original excerpts, distinct locations, and independent review', async () => {
  const quoteA = 'API 접근은 승인된 요청의 서명을 확인한 뒤에만 허용됩니다.';
  const quoteB = 'API 오류 응답은 실패 코드와 재시도 조건을 명시해서 반환합니다.';
  const rows = [
    {segment:5,part:{unit:'page' as const,start:2,end:2,text:'😀 안내문 '+quoteA}},
    {segment:8,part:{unit:'page' as const,start:4,end:4,text:quoteB}},
    {segment:9,part:{unit:'page' as const,start:4,end:4,text:'같은 페이지에서 수집한 추가 키워드를 확인합니다.'}},
  ];
  const phases: string[] = [];
  const request: typeof fetch = async (_input,init) => {
    const body = JSON.parse(String(init?.body));
    const phase=body.response_format.json_schema.name;
    phases.push(phase);
    const data=JSON.parse(body.messages[1].content);
    if (phase==='topic_generation') {
      assert.equal(data.passages.length,2);
      assert.equal(body.store,false);
    } else assert.deepEqual(data.candidates.map((item:{label:string})=>item.label),['API','파이썬']);
    const content = phase==='topic_generation' ? {topics:[
      {label:'API',evidence:[{segment:5,quote:quoteA},{segment:8,quote:quoteB}]},
      {label:'파이썬',evidence:[{segment:5,quote:quoteA},{segment:8,quote:quoteB}]},
      {label:'역사',evidence:[{segment:5,quote:'실제 문서에서 뽑지 않은 가상의 인용문을 검증합니다.'},{segment:9,quote:quoteB}]},
      {label:'임의의 생성 라벨',evidence:[{segment:5,quote:quoteA},{segment:8,quote:quoteB}]},
    ]} : {accepted:['API','역사','임의의 생성 라벨']};
    return Response.json({model:'fixture-topic',choices:[{message:{content:JSON.stringify(content)}}],
      usage:{prompt_tokens:40,completion_tokens:10,total_tokens:50}});
  };
  const model=catalogTopicModel({CIBO_TOPIC_URL:'https://fixture.invalid/v1/chat/completions',CIBO_TOPIC_MODEL:'fixture-topic',
    CIBO_TOPIC_INPUT_USD_PER_MILLION:'1',CIBO_TOPIC_OUTPUT_USD_PER_MILLION:'3'},request)!;
  const tested=await model(rows,false);
  assert.equal(tested.outcome,'verified');
  assert.deepEqual(tested.topics,[{label:'API',evidence:[
    {segment:5,offset:6,text:quoteA,unit:'page',start:2},
    {segment:8,offset:0,text:quoteB,unit:'page',start:4},
  ]}]);
  assert.deepEqual(phases,['topic_generation','topic_verification']);
  assert.deepEqual(tested.usage.map(call=>[call.model,call.tokens]),[
    ['fixture-topic',50],['fixture-topic',50],
  ]);
  assert.ok(tested.usage.every(call=>Math.abs((call.rate ?? 0)-1.4)<1e-8));
});

test('topic model abstains on absent source coverage and reports unavailable requests', async () => {
  const text = '한 단락에 적힌 설명이 충분히 길어도 서로 다른 원문 위치의 근거는 아닙니다.';
  const model=catalogTopicModel({CIBO_TOPIC_URL:'https://fixture.invalid/v1/chat/completions',CIBO_TOPIC_MODEL:'fixture'},
    async ()=>new Response('',{status:503}))!;
  const onlyOne=await model([{segment:0,part:{unit:'line',start:1,end:1,text}}],false);
  assert.deepEqual(onlyOne,{outcome:'no_evidence',topics:[],usage:[]});
  const failed=await model([1,2].map(start=>({segment:start,part:{unit:'page',start,end:start,text}})),false);
  assert.equal(failed.outcome,'unavailable');
  assert.equal(failed.topics.length,0);
  assert.equal(failed.usage[0].tokens,null);
});


test('bibliography selects an explicitly labeled format and omits ambiguous editions', () => {
  const part = (text: string, chapterTitle = '판권') => [{segment:4,part:{unit:'chapter' as const,start:5,end:5,text,chapterTitle}}];
  const editions = part('ISBN 978-89-522-2807-9\nISBN 978-89-522-2808-6 (e-pub)\nISBN 978-89-522-2809-3 (PDF)');
  assert.equal(editionIsbn(editions, 'epub').isbn,'9788952228086');
  assert.equal(editionIsbn(editions, 'pdf').isbn,'9788952228093');
  assert.equal(editionIsbn(part('ISBN 978-89-522-2808-6'), 'epub').isbn,null);
  assert.equal(editionIsbn(part('ISBN 978-89-522-2807-9 (epub)\nISBN 978-89-522-2808-6 (epub)'), 'epub').isbn,null);
  assert.equal(editionIsbn(part('ISBN 978-89-522-2808-0 (epub)'), 'epub').candidates.length,0);
  assert.equal(editionIsbn(part('ISBN 978-89-522-2807-9 ISBN 978-89-522-2808-6 (epub)'), 'epub').isbn,'9788952228086');
  assert.deepEqual(editionIsbn([], 'epub',['urn:isbn:9781633436114','urn:uuid:abc']),{
    isbn:'9781633436114',evidence:null,isbnSource:'epubMetadata',candidates:['9781633436114'],
  });
  assert.equal(editionIsbn(editions,'epub',['urn:isbn:9781633436114']).isbn,null);
  assert.equal(editionIsbn(part('ISBN 0-201-61622-X (PDF)'), 'pdf').isbn,'9780201616224');
  assert.equal(editionIsbn(part('참고 자료: ISBN 978-89-522-2808-6 (e-pub)', '참고문헌'), 'epub').isbn,null);
  assert.equal(editionIsbn(part('ISBN 978-89-522-2808-6 (e-pub)', '연구 방법'), 'epub').isbn,null);

});

test('book keyword evidence requires distinct body sections and valid source offsets', () => {
  const text = '😀 ' + '설명 '.repeat(30) + '수학 원리에 관한 문장';
  const part = (segment:number, start:number, chapterTitle:string) => ({
    segment,part:{unit:'chapter' as const,start,end:start,text,chapterTitle},
  });
  const first = part(1,2,'수학');
  assert.deepEqual(bookKeywordEvidence([first,part(2,2,'수학'),part(3,3,'참고문헌')]),[]);
  const [concept] = bookKeywordEvidence([first,part(2,3,'철학')]);
  assert.equal(concept.label,'수학 원리');
  const [hit] = concept.evidence;
  assert.equal(Array.from(text).slice(hit.offset,hit.offset+Array.from(hit.text).length).join(''),hit.text);
});


test('catalog prefers the author and publisher from the imprint over PDF production metadata', () => {
  const attributes = catalogAttribution([
    {segment:0,part:{unit:'page',start:1,end:1,text:'표제지',documentTitle:'Untitled',author:'KPC_MJ'}},
  ],[
    {segment:3,part:{unit:'page',start:4,end:4,text:'지은이 │ 켄 크림슈타인\n펴낸곳 │ 도서출판 더숲\nISBN 979-11-86900-88-8'}},
  ]);
  assert.deepEqual(attributes,{title:null,author:'켄 크림슈타인',publisher:'도서출판 더숲'});
});


test('damaged PDF copyright text retains an unlabeled ISBN as an unconfirmed candidate', () => {
  const text = '문 학 과 지성 소설 명 작 선 27 여 수 의 사랑\n초판 1 쇄 발 행 _1995 년 7 월 25 일\n' +
    '15841 978-89-320-2280-2 03810\n이 책 의 판 권 은 지 은 이 와 문 학 과 지 성 사 에 있습니다.';
  const page = (text: string) => [{segment:7,part:{unit:'page' as const,start:8,end:8,text}}];
  const result = editionIsbn(page(text),'pdf');
  assert.deepEqual(result.candidates,['9788932022802']);
  assert.equal(result.isbn,null);
  assert.deepEqual(editionIsbn(page('참고 자료 978-89-320-2280-2'),'pdf').candidates,[]);
  assert.deepEqual(editionIsbn(page(text.replace('2280-2','2280-1')),'pdf').candidates,[]);
});

test('broken Korean word fragments do not become document keywords', () => {
  const fragments = '에서 었다 이었다 하게 함께 다시 들이 들은 ';
  const parts:Segment[] = [8,9].map(start=>({unit:'page',start,end:start,text:fragments.repeat(5)}));
  const result = deriveCatalog('텍스트 변환 결과.pdf',parts.map((part,segment)=>({part,segment})),[]);
  assert.deepEqual(result.keywords,[]);
});


test('PDF keyword sampling skips text layers dominated by isolated Korean syllables', () => {
  const damaged = '문 학 과 지 성 소 설 명 작 선 여 수 의 사 랑 이 책 판 권 기억 추억 '.repeat(15);
  const clean = '백업은 데이터베이스 복구에 필요합니다. 복구 단계별 백업 보존 기간을 설명합니다.';
  const samples = (text:string) => [8,9].map((start,segment)=>({segment,part:{unit:'page' as const,start,end:start,text}}));
  assert.deepEqual(deriveCatalog('스캔본.pdf',samples(damaged),[]).keywords,[]);
  assert.equal(keywordText(samples(clean)[0].part),clean);
});


test('literary citations retain the actual occurrence and both ends of its supporting span', () => {
  const parts:Segment[] = [
    {unit:'chapter',start:1,end:1,text:'나는 말했다. “정말 외로웠어.”'},
    {unit:'chapter',start:2,end:2,text:'나는 혼자 일어나 식사했다. ' + '😀아침 '.repeat(45) +
      '나는 말했다. “혼자 남았어. ' + '낯선 길을 걸었지. '.repeat(9) + '친구도 없었어.”'},
  ];
  const catalog = deriveCatalog('홀로 걷기.epub',[],[],parts,parts,undefined,[0,1]);
  const hit = catalog.topicEvidence?.find(topic=>topic.label==='소외와 외로움')?.evidence[1];
  assert.ok(hit);
  assert.match(hit.text,/혼자 남았어/);
  assert.match(hit.text,/친구도 없었어/);
  assert.doesNotMatch(hit.text,/혼자 일어나 식사했다/);
  assert.equal(Array.from(parts[1].text).slice(hit.offset,hit.offset+Array.from(hit.text).length).join(''),hit.text);
});
test('chapter concepts link a teaching heading to its body, preserving the original citation', async () => {
  const {chapterConcepts} = await import('./chapter-concepts.js');
  const source = (segment:number,chapterTitle:string,text:string) => ({segment,part:{
    unit:'chapter' as const, start:segment+1,end:segment+1,chapterTitle,text,
  }});
  const heading = source(0,'밀가루로 알아보는 암흑 물질','암흑 물질');
  const body = source(1,'책 제목','😀 관측에서는 암흑 물질dark matter의 존재를 추론한다.');
  const [concept] = chapterConcepts([heading,body],'책 제목');
  assert.equal(concept.label,'암흑 물질');
  assert.deepEqual(concept.aliases,['암흑물질','dark matter']);
  assert.equal(concept.evidence[0].segment,1);
  assert.deepEqual(chapterConcepts([heading,source(1,'다른 장',body.part.text)],'책 제목'),[]);
});

test('normalizes imprint display fields and keeps an ebook date distinct from an ISBN candidate', () => {
  const text = '판권\n지은이 제프  엥겔스타인\n옮긴이 항성\n전자책 펴낸날 2025년 5월 16일\nISBN 978-89-6262-659-9 05400'.normalize('NFD');
  const parts = [{segment:1,part:{unit:'chapter' as const,start:2,end:2,chapterTitle:'판권',text}}];
  const result = catalogAttribution([],parts);
  assert.equal(result.author,'제프 엥겔스타인');
  assert.equal(result.translator,'항성');
  assert.equal(result.ebookPublishedOn,'2025-05-16');
  assert.equal(editionIsbn(parts,'epub').isbn,null);
  assert.deepEqual(editionIsbn(parts,'epub').candidates,['9788962626599']);
});

test('explanation lookup requires a single, unqualified chapter concept', async () => {
  const {explanationConcept} = await import('./chapter-concepts.js');
  for (const q of ['암흑 물질','Dark Matter','Cibo Drive 암흑물질에 대한 내용을 확인해서 알려줘.'])
    assert.equal(explanationConcept(q),'암흑 물질');
  for (const q of ['암흑물질과 암흑에너지의 차이를 알려줘','2024년 이후 암흑물질 관측을 설명해줘'])
    assert.equal(explanationConcept(q),undefined);
});

test('ISBN enrichment distinguishes title and edition conflicts and verifies subject excerpts', async () => {
  const {matchesEdition,nonfictionClass,supportedSubjects} = await import('./isbn-enrichment.js');
  const book = {provider:'국립중앙도서관' as const,isbn:'9788962626599',title:'우주를 만드는 16가지 방법',author:'제프 엥겔스타인',
    publisher:'동아시아',format:'전자책 EPUB',subjects:['암흑 물질','미확인 주제'],url:'https://www.nl.go.kr/'};
  assert.ok(matchesEdition(book,book.title.normalize('NFD'),book.author,false,'epub'));
  assert.equal(matchesEdition(book,'다른 책',book.author,true,'epub'),false);
  assert.equal(matchesEdition({...book,format:'종이책'},book.title,book.author,false,'epub'),false);
  assert.equal(matchesEdition(book,book.title,'다른 저자',true,'epub'),false);
  assert.equal(matchesEdition({...book,format:undefined},book.title,book.author,false,'epub'),false);
  assert.equal(nonfictionClass('443.1'),'자연과학');
  assert.equal(nonfictionClass('813.6'),null);
  const [subject] = supportedSubjects(book.subjects,[{segment:3,part:{start:2,end:2,unit:'chapter',text:'암흑 물질의 존재는 관측으로 추론한다.'}}]);
  assert.equal(subject.label,'암흑 물질');
  assert.equal(subject.evidence[0].segment,3);
});

test('ISBN extraction distinguishes digital, print, original and cited identifiers without losing source offsets', () => {
  const row = (text:string,chapterTitle='판권') => ({segment:1,part:{unit:'chapter' as const,start:2,end:2,text,chapterTitle}});
  const dual = row('ISBN\n979-11-303-2393-0 (03500)\neISBN\n979-11-303-9225-7 (05500)');
  const result = editionIsbn([dual],'epub');
  assert.equal(result.isbn,'9791130392257');
  const e = result.evidence!;
  assert.equal(Array.from(dual.part.text).slice(e.offset,e.offset+Array.from(e.text).length).join(''),e.text);
  assert.equal(editionIsbn([row('전자책 ISBN 978-89-522-7374-1')],'epub').isbn,'9788952273741');
  assert.equal(editionIsbn([row('ISBN 979–11–6224–735–8 95000')],'pdf').candidates[0],'9791162247358');
  assert.deepEqual(editionIsbn([row('89-7199-005-8 03910','구간 5')],'epub').candidates,['9788971990056']);
  assert.deepEqual(editionIsbn([row('전화 031-955-1350')],'epub').candidates,[]);
  assert.deepEqual(editionIsbn([row('ISBN\n978\n-\n89\n-\n6848\n-\n932\n-\n7 95000\nEnglish\nedition\nof Introducing Python, ISBN 9781449359362'),
    row('[1] Other title, ISBN 9780201616224','참고문헌')],'epub').candidates,['9788968489327']);
  assert.deepEqual(editionIsbn([row('ISBN 9788997924912 95000 (전자책)\n(종이책 ISBN 9788997924875)')],'pdf').candidates,['9788997924912']);
  assert.equal(editionIsbn([row('ISBN 9791185221304')],'epub',['9788996776659']).isbn,null);
  assert.equal(editionIsbn([],'epub',['ISBN 979-11-94156-12-3(05190)']).isbn,'9791194156123');
  assert.equal(editionIsbn([],'epub',[],['9781098175511']).isbn,null);
});

test('cell offsets survive multiline values and astral characters across search passages',async()=>{
  const {officeDetails}=await import('./office-evidence.js');
  const text='[비용] A3=😀\n'+'단'.repeat(812)+' | B3=25';
  const offset=Array.from(text).length-5;
  const hits=splitPassages([{unit:'line',sheet:'비용',start:3,end:3,text,
    cells:[{address:'A3',offset:5,length:offset-8},{address:'B3',offset,length:5}]}]);
  assert.equal(hits.length,2);
  assert.ok(hits.every(h=>h.start===3&&h.end===3));
  const last=hits.at(-1)!;
  const detail=officeDetails(last,last.offset,(at,n)=>Array.from(text).slice(at,at+n).join(''));
  assert.equal(detail.cellCitations?.at(-1)?.previewUrl,'B3=25');
});

test('displayed locations follow source page numbers, not internal chunk ordinals',async()=>{
  const {citationLocation,citeAt}=await import('./citation-location.js');
  const page={unit:'page' as const,start:5,end:5,segment:3};
  const url='https://example.test/?file=one&segment=3&offset=0&length=795&revision=0&read=1';
  assert.equal(citeAt(citationLocation('report.pdf',page),url),'[5쪽]('+url+')');
  assert.equal(citationLocation('deck.PPTX',page),'슬라이드 5');
  assert.equal(citationLocation('book.epub',{...page,unit:'chapter'}),'전자책 구간 5');
  assert.equal(citationLocation('guide.docx',{...page,unit:'paragraph',end:7}),'문단 5–7');
  assert.equal(citationLocation('unknown.pdf',{...page,start:0}),'원문');
  assert.equal(citeAt('A] B!B3',url),'[A\\] B!B3]('+url+')');
});
