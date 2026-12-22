import assert from 'node:assert/strict';
import {test} from 'node:test';
import {describeComparisonEvidence,filenameRule} from './comparison-support.js';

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
