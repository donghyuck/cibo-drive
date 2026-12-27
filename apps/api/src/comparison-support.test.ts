import {correlation} from './mcp-timing.js';
import {datedClues} from './comparison-date.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {titleKey,discoveryKey} from './title-match.js';
import {comparisonSources,describeComparisonEvidence,filenameRule,selectComparisonPassages} from './comparison-support.js';

test('filename dates and versions require exact boundaries without ambiguous concatenation',()=>{
  const pattern=(hint:string)=>new RegExp((filenameRule(hint) as {pattern:string}).pattern,'iu');
  const date=pattern('2023-09-15');
  assert.ok(date.test('보고서(2023.9.15).pdf'));
  assert.ok(!date.test('보고서_202309150.pdf'));
  assert.ok(!pattern('2023-01-12').test('보고서_2023112.pdf'));
  assert.ok(pattern('2025년 12월 19일').test('보고서_251219.pdf'));
  assert.ok(!pattern('2025년 12월 19일').test('보고서_2512190.pdf'));
  assert.ok(pattern('v1').test('매뉴얼_v1.pdf'));
  assert.ok(!pattern('v1').test('매뉴얼_v10.pdf'));
  assert.ok(!pattern('v1').test('매뉴얼_v1.2.pdf'));
  assert.ok(!pattern('1.2').test('보고서_1.20.pdf'));
  assert.ok(!pattern('1.2').test('보고서_2.1.2.pdf'));
  assert.ok(!pattern('v1.2').test('보고서_v1.2-rc1.pdf'));
  assert.equal(filenameRule('2025-02-30'),undefined);
});

test('comparison field evidence preserves exact versions, units, conditions and document identity',()=>{
  const base={name:'동명 자료.pdf',path:['회사','동명 자료.pdf'],storageId:1,registeredAt:'2026-12-01T00:00:00Z',start:1,segment:0,offset:0};
  const hits=[
    {...base,fileId:'a',revision:2,previewUrl:'a2',text:'JavaScript 사용\nSpring Framework 버전 : 5.3.37\nWAS 최소 9 이상\n메모리 10.58GB / 15.50 GB'},
    {...base,fileId:'b',revision:0,previewUrl:'b0',text:'Java 17\nSpring Framework 5.3\nWAS Tomcat 9'},
    {...base,fileId:'a',revision:1,previewUrl:'a1',text:'Spring Framework 5.3.29'},
  ];
  const fields=['Java','Spring Framework','WAS','메모리'].map(label=>({label,aliases:[]}));
  const data=describeComparisonEvidence(hits,fields);
  assert.deepEqual(data.documents.map(d=>[d.fileId,d.revision]),[['a',2],['b',0],['a',1]]);
  const current=data.documents[0];
  assert.ok(current.unmatchedFieldIndexes.includes(0));
  assert.match(current.fieldCoverage.find(f=>f.fieldIndex===1)!.excerpt,/5\.3\.37/);
  assert.match(current.fieldCoverage.find(f=>f.fieldIndex===2)!.excerpt,/최소 9 이상/);
  assert.match(current.fieldCoverage.find(f=>f.fieldIndex===3)!.excerpt,/10\.58GB \/ 15\.50 GB/);
  for(const doc of data.documents) for(const match of doc.fieldCoverage)
    assert.ok(hits[match.resultIndex].text.includes(match.excerpt));
});

test('title discovery normalizes typography and selected translations, not version numbers',()=>{
  for(const title of ['AI Engineer’s Handbook',"AI Engineer's Handbook",'AI_엔지니어-핸드북','인공 지능 엔지니어 핸드북'])
    assert.equal(titleKey(title),titleKey('AI Engineers Handbook'));
  assert.equal(titleKey('Developers Guide'),titleKey('Developer’s Guide'));
  assert.notEqual(titleKey('C++ Guide'),titleKey('C# Guide'));
  for(const q of ['v1','1.2','2023-09-15','...'])assert.equal(discoveryKey(q),null);
});

test('comparison reranking favors actual field values and keeps distinct sources and exact links',()=>{
  const base={name:'report',path:['report'],storageId:1,registeredAt:'2026-01-01',start:1,segment:0,offset:0,revision:0};
  const hits=[
    {...base,fileId:'a',text:'WAS',rankScore:0.90,previewUrl:'a1'},
    {...base,fileId:'a',text:'WAS 최소 9 이상',rankScore:0.85,previewUrl:'a2'},
    {...base,fileId:'b',text:'WAS 10',rankScore:0.80,previewUrl:'b1'},
    {...base,fileId:'c',text:'WAS 99',rankScore:0.05,previewUrl:'c1'},
  ];
  const fields=[{label:'WAS',aliases:[]}];
  assert.deepEqual(selectComparisonPassages(hits,fields,2).map(x=>x.previewUrl),['a2','b1']);
  assert.equal(selectComparisonPassages(hits,[],1)[0],hits[0]);
});

test('pairing reserves a shared top hit for the target with no alternative',()=>{
  const hit=(fileId:string,rankScore:number)=>({fileId,rankScore,text:'source',previewUrl:'https://example.org/'+fileId});
  const only={results:[hit('A',0.9)]};
  assert.deepEqual(comparisonSources([{results:[hit('A',0.92),hit('B',0.88)]},only]),
    {primaryResultIndexes:[1,0],missingEvidence:[]});
  for(const fallback of [hit('C',0.1),{...hit('C',0.9),text:' '},{...hit('C',0.9),previewUrl:''}]){
    assert.deepEqual(comparisonSources([only,{results:[hit('A',0.92),fallback]}]).missingEvidence,[1]);
  }
});

test('comparison dates require a valid, unambiguous date and preserve day boundaries',()=>{
  const c=datedClues('연수 플랫폼 2025년 12월 19일 보관 기간',['2025-12-19'])!;
  assert.ok(new RegExp(c.pattern,'u').test('제품_251219.pdf'));
  assert.ok(!new RegExp(c.pattern,'u').test('제품_2512190.pdf'));
  assert.equal(datedClues('2025-02-30 연수 플랫폼'),undefined);
  assert.equal(datedClues('2025-01-02 부터 2025-01-03 까지'),undefined);
});

test('concurrent mail is classified without joining distinct turns or logging raw IDs',()=>{
  const token='sensitive-token';
  const doc=correlation('search_comparison_evidence',token,{'openai-turn-id':'first-turn'});
  const same=correlation('search_passages',token,{}, {'openai/turnId':'first-turn'});
  const mail=correlation('search_mail',token,{'openai-turn-id':'other-turn'});
  assert.equal(doc.category,'document');
  assert.equal(mail.category,'mail');
  assert.ok(doc.turn && doc.turn===same.turn);
  assert.notEqual(doc.callId,same.callId);
  assert.notEqual(doc.turn,mail.turn);
  assert.equal(doc.connection,mail.connection);
  assert.notEqual(doc.connection,correlation('search_mail','second',{}).connection);
  assert.equal(correlation('search_mail',token,{}).turn,undefined);
  assert.doesNotMatch(JSON.stringify(doc),/sensitive-token|first-turn/);
});

test('compound EPUB citations prefer the complete definition over a later partial passage in the same chapter',()=>{
  const base={fileId:'book',revision:2,name:'Architecture.epub',path:[],storageId:1,registeredAt:'',start:76};
  const passage=(segment:number,offset:number,text:string)=>({...base,segment,offset,text,
    previewUrl:'https://example.test/?file=book&segment='+segment+'&offset='+offset+'&source=A%2FB'});
  const fields=[
    {label:'배포 독립성',aliases:['independent deployment']},
    {label:'기능 응집도',aliases:['functional cohesion']},
    {label:'외부 구현 정적 결합도',aliases:['external implementation static coupling']},
  ];
  const coupling='Low external implementation static coupling';
  const complete=passage(102,1578,['Independent deployment is required','High functional cohesion',coupling].join('\n'));
  const partial=passage(104,550,'Dynamic coupling concerns communication.\n'+coupling);
  for(const hits of [[partial,complete],[complete,partial]]){
    const evidence=describeComparisonEvidence(hits,fields).documents[0].conditionEvidence!;
    assert.equal(evidence.length,3);
    for(const item of evidence){
      assert.equal(item.status,'candidate');
      assert.equal(item.previewUrl,complete.previewUrl);
      assert.equal(hits[item.resultIndex!],complete);
      assert.ok(complete.text.includes(item.quote!));
    }
  }
  const only=describeComparisonEvidence([partial],fields).documents[0].conditionEvidence!;
  assert.deepEqual(only.map(e=>e.status),['unconfirmed','unconfirmed','candidate']);
  assert.ok(only.slice(0,2).every(e=>!('previewUrl' in e)));
  assert.equal(only[2].quote,coupling);
});

test('split conditions keep their own URLs, amounts and exceptions without borrowing other revisions or headings',()=>{
  const base={fileId:'policy',name:'Rules.pdf',revision:2,path:[],storageId:1,registeredAt:'',start:1,segment:0,offset:0};
  const hits=[
    {...base,text:'검수 기한은 납품 후 10일 이내 (공휴일 제외)',previewUrl:'deadline'},
    {...base,text:'지체 배상금은 하루 0.1%\n상한액:\n면제 사유?',previewUrl:'penalty'},
    {...base,revision:1,text:'상한액 5%',previewUrl:'old'},
    {...base,fileId:'other',text:'면제 사유는 천재지변',previewUrl:'other'},
  ];
  const fields=['검수 기한','지체 배상금','상한액','면제 사유'].map(label=>({label,aliases:[]}));
  const doc=describeComparisonEvidence(hits,fields).documents[0];
  assert.deepEqual(doc.conditionEvidence!.map(e=>e.previewUrl),['deadline','penalty',undefined,undefined]);
  assert.equal(doc.conditionEvidence![0].quote,hits[0].text);
  assert.equal(doc.conditionEvidence![1].quote,'지체 배상금은 하루 0.1%');
  assert.equal(describeComparisonEvidence(hits,fields.slice(0,1)).documents[0].conditionEvidence,undefined);
});
