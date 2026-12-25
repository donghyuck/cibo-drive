import assert from 'node:assert/strict';
import {test} from 'node:test';
import {comparisonAnswerPlan, verificationScope} from './comparison-answer.js';

const hit={fileId:'a',revision:1,rankScore:1,text:'보존 기간 90일',previewUrl:'https://example.test/a'};
const field={fieldIndex:0,resultIndex:0,excerpt:hit.text,clipped:false};
const doc={fileId:'a',revision:1,fieldCoverage:[field],unmatchedFieldIndexes:[] as number[]};
const target={status:'ok',results:[hit],documents:[doc]};
type Target=Parameters<typeof comparisonAnswerPlan>[0][number];
function check(t:Target,question='보존 기간',weak:number[]=[],primary:number|null=0){
  return comparisonAnswerPlan([t],[question],[[['보존'],['기간']]],[verificationScope(question)],[primary],weak);
}

test('a complete scoped source is sufficient, but a full read or absence check is not',()=>{
  assert.equal(check(target).action,'answer_now');
  for(const q of ['문서 전체 보존 기간 검토','보존 기간 누락 여부','보존 기간 마지막 행 확인'])
    assert.equal(check(target,q).action,'verify_gaps');
  assert.equal(verificationScope('전문을 읽고 마지막 문단까지 확인','end'),'full');
});

test('the last segment must contain relevant evidence for the same version',()=>{
  const q='문서 끝의 보존 기간';
  const end={...hit,verifiedEnd:true};
  assert.equal(check({...target,results:[end]},q).action,'answer_now');
  for(const other of [{...end,revision:2},{...end,fileId:'b'},{...end,text:'마침'}])
    assert.equal(check({...target,results:[hit,other]},q).action,'verify_gaps');
});

test('weak, clipped, conflicting, unidentified and missing facts must not trigger early answers',()=>{
  for(const t of [
    {...target,status:'revision_changed'}, {...target,results:[{...hit,previewUrl:''}]},
    {...target,documents:[{...doc,unmatchedFieldIndexes:[1]}]},
    {...target,documents:[{...doc,fieldCoverage:[{...field,clipped:true}]}]},
    {...target,documents:[{...doc,fieldCoverage:[field,{...field,excerpt:'보존 기간 60일'}]}]},
    {...target,results:[{...hit,text:'보존 기간 안내'}]},
  ]) assert.equal(check(t).action,'verify_gaps');
  assert.equal(check(target,undefined,[0]).action,'verify_gaps');
  assert.equal(check(target,undefined,[],null).action,'verify_gaps');
});

test('only the insufficient target is sent for review',()=>{
  const plan=comparisonAnswerPlan([target,{status:'title_not_found',results:[]}],['보존 기간','신규 계약'],
    [[['기간']],[['계약']]],['facts','facts'],[0,null],[]);
  assert.deepEqual(plan.gaps.map(x=>x.index),[1]);
});
