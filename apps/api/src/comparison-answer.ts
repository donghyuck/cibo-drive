import {asksQuantity,evaluateBody} from './comparison-concepts.js';

type Scope='facts'|'end'|'full';
type Hit={fileId:string; revision:number; text:string; previewUrl:string; rankScore:number; verifiedEnd?:boolean};
type Target={
  status:string;
  results:Hit[];
  identity?:{status:string};
  documents?:Array<{
    fileId:string;revision:number;
    fieldCoverage:Array<{fieldIndex:number;resultIndex:number;excerpt:string;clipped:boolean}>;
    unmatchedFieldIndexes:number[];
  }>;
};

export function verificationScope(question:string,scope?:Scope):Scope {
  if(scope==='full'||/전문을?\s*(읽|확인)|문서\s*전체|누락\s*없이|전수\s*(조사|검토)|빠짐없이|모든\s*조항|\b(entire|exhaustive|full text|all clauses)\b/iu.test(question))return 'full';
  if(scope==='end'||/본문\s*끝|문서\s*끝|마지막\s*(구간|문단|페이지|행|조항)|\b(last (page|paragraph|line)|end of (the )?(text|document))\b/iu.test(question))return 'end';
  return 'facts';
}

// Advisory only. Never suppress a requested source read or hide partial evidence.
export function comparisonAnswerPlan(
  targets:Target[],questions:string[],concepts:string[][][],scopes:Scope[],
  primary:(number|null)[],weak:number[],
){
  const checks=targets.map((target,index)=>{
    const resultIndex=primary[index];
    const hit=resultIndex==null?undefined:target.results[resultIndex];
    const reasons:string[]=[];
    if(target.status!=='ok')reasons.push(target.status);
    if(!hit?.text.trim() || !hit.previewUrl)return {index,reasons:[...reasons,'missing_source']};
    const same=(r:Hit)=>r.fileId===hit.fileId && r.revision===hit.revision;
    const document=target.documents?.find(d=>d.fileId===hit.fileId && d.revision===hit.revision);
    const parts=target.results.filter(same);
    const assessment=evaluateBody(parts,concepts[index],questions[index]);
    if(weak.includes(index)||!assessment.sufficient||!concepts[index].length||assessment.missing.length)
      reasons.push('partial_concepts');
    if(!document || document.unmatchedFieldIndexes.length) reasons.push('missing_fields');
    if(scopes[index]==='full')reasons.push('full_read_requested');
    const endIndex=target.results.findIndex(r=>same(r)&&r.verifiedEnd);
    if(scopes[index]==='end'){
      if(endIndex<0)reasons.push('unverified_end');
      else if(!evaluateBody([target.results[endIndex]],concepts[index],questions[index]).sufficient)
        reasons.push('check_end_context');
    }
    if(/미기재|기재되지|존재하지|빠진 항목|누락 여부|\b(absent|omitted|not mentioned)\b/iu.test(questions[index]))
      reasons.push('verify_absence');
    const fields=document?.fieldCoverage??[];
    for(const id of new Set(fields.map(f=>f.fieldIndex))){
      const excerpts=fields.filter(f=>f.fieldIndex===id);
      if(excerpts.every(f=>f.clipped)) reasons.push('check_clipped_context');
      if(asksQuantity(questions[index]) && !excerpts.some(f=>/\d/u.test(f.excerpt)))reasons.push('check_value');
      const values=new Set(excerpts.flatMap(f=>f.excerpt.match(/\d+(?:[.,]\d+)*\s*(?:일|분|년|개|시간|원|GB|%|days?)/giu)??[]));
      if(values.size>1)reasons.push('check_conflict');
    }
    if(target.identity?.status==='ambiguous_filename_match' && target.documents?.some(d=>
      d.fileId!==hit.fileId && !d.unmatchedFieldIndexes.length &&
      evaluateBody(target.results.filter(r=>r.fileId===d.fileId&&r.revision===d.revision),concepts[index],questions[index]).sufficient))
      reasons.push('verify_identity');
    return {index,reasons:[...new Set(reasons)],...(endIndex>=0?{endResultIndex:endIndex}:{})};
  });
  const gaps=checks.filter(c=>c.reasons.length);
  return {action:gaps.length?'verify_gaps':'answer_now',gaps,
    verifiedEnds:checks.flatMap(c=>c.endResultIndex===undefined?[]:[{index:c.index,resultIndex:c.endResultIndex}])};
}
