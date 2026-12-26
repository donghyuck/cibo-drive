import assert from 'node:assert/strict';
import {test} from 'node:test';
import {businessCases} from '../fixtures/comparison-business.js';
import {comparisonConcepts,evaluateBody,expansionTerms} from './comparison-concepts.js';
import {selectComparisonPassages} from './comparison-support.js';

function passage(fileId:string,text:string,rankScore=0.8,revision=1) {
  return {fileId,text,rankScore,revision,previewUrl:'https://example.org/'+fileId,
    name:'summary',path:[],storageId:1,registeredAt:'2026-01-01',start:1,segment:0,offset:0};
}

test('business comparisons promote concrete answers over more similar overviews',()=>{
  for(const item of businessCases)for(const [i,name] of item.names.entries()){
    const question=name+' '+item.question;
    const fields=item.fields.map(label=>({label,aliases:[]}));
    const overview=passage('overview',name+' '+item.overview,0.91);
    const policy=passage('policy',item.texts[i],0.75);
    const concepts=comparisonConcepts(question,fields);
    assert.equal(evaluateBody([overview],concepts,question).sufficient,false,question);
    const hits=[overview,policy];
    const assessment=evaluateBody(hits,concepts,question);
    assert.ok(assessment.sufficient,question);
    const [chosen]=selectComparisonPassages(hits,fields,1,question,assessment.bonuses);
    assert.ok(chosen.text.includes(item.values[i]),question);
    assert.equal(chosen.previewUrl,policy.previewUrl);
  }
});

test('concepts are per target and per revision, including English synonyms and OCR spacing',()=>{
  const q='검색과 생성 품질을 분리 평가';
  const concepts=comparisonConcepts(q,[{label:'메모리',aliases:['memory']}]);
  assert.ok(!concepts.flat().includes('memory'));
  const a=passage('A','retrieval evaluation');
  const b=passage('A','separate generation',0.8,2);
  assert.ok(!evaluateBody([a,b],concepts,q).sufficient);
  assert.ok(evaluateBody([a,{...b,revision:1}],concepts,q).sufficient);
  const more=expansionTerms(concepts,evaluateBody([a],concepts,q).missing);
  assert.ok(more.includes('generation'));
  assert.ok(evaluateBody([passage('A','합 계 ₩20,000 부가세포함')],
    comparisonConcepts('합계 부가세',[]),'합계 부가세').sufficient);
});

test('target-specific terms can find a source-language equivalent without global vocabulary changes',()=>{
  const question='원격 근무 승인 절차';
  const focused=[{label:'승인권자',aliases:['approver']}];
  const concepts=comparisonConcepts(question,[],[],focused);
  assert.equal(evaluateBody([passage('x','Remote work handbook')],concepts,question).sufficient,false);
  assert.ok(evaluateBody([passage('y','The approver is the line manager.')],concepts,question).sufficient);
});

test('separate backup frequency is supported by an explicit alternate location and cadence',()=>{
  const q='별도 백업 주기';
  const concepts=comparisonConcepts(q,[]);
  assert.ok(evaluateBody([passage('x','다른 장소에 매주 백업한다.')],concepts,q).sufficient);
  assert.ok(!evaluateBody([passage('x','매주 백업한다.')],concepts,q).sufficient);
  assert.ok(!evaluateBody([passage('x','다른 장소에 백업한다.')],concepts,q).sufficient);
});
