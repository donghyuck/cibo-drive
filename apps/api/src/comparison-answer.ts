import {datedClues} from './comparison-date.js';
import {asksQuantity,evaluateBody} from './comparison-concepts.js';

type Scope='facts'|'end'|'full';
type Hit={fileId:string; name?:string; revision:number; text:string; previewUrl:string; rankScore:number; verifiedEnd?:boolean};
type Target={
  status:string;
  results:Hit[];
  identity?:{status:string};
  documents?:Array<{
    fileId:string;revision:number;
    fieldCoverage:Array<{fieldIndex:number;resultIndex:number;excerpt:string;clipped:boolean;fieldLine?:string}>;
    unmatchedFieldIndexes:number[];
    conditionEvidence?:Array<{fieldIndex:number;status:string}>;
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
  primary:(number|null)[],weak:number[],fieldsByName:{label:string;aliases:string[]}[]=[],
  requiredConcepts:string[][]=[],
){
  // A heterogeneous comparison can ask for facts on only one side.
  // Keep global fields mandatory unless another target explicitly owns them.
  const required=fieldsByName.map(field=>{
    const terms=[field.label,...field.aliases].map(t=>t.normalize('NFC').toLowerCase().trim());
    return concepts.map(groups=>groups.some(group=>group.some(term=>terms.includes(term))));
  });
  const checks=targets.map((target,index)=>{
    const resultIndex=primary[index];
    const hit=resultIndex==null?undefined:target.results[resultIndex];
    const reasons:string[]=[];
    if(target.status!=='ok')reasons.push(target.status);
    if(!hit?.text.trim() || !hit.previewUrl)return {index,reasons:[...reasons,'missing_source']};
    const same=(r:Hit)=>r.fileId===hit.fileId && r.revision===hit.revision;
    const document=target.documents?.find(d=>d.fileId===hit.fileId && d.revision===hit.revision);
    const parts=target.results.filter(same);
    const date=datedClues(questions[index]);
    if(date&&!parts.some(p=>new RegExp(date.pattern,'u').test((p.name??'')+' '+p.text)))reasons.push('verify_date');
    const assessment=evaluateBody(parts,concepts[index],questions[index]);
    const applies=(id:number)=>!required[id]?.some(Boolean)||required[id][index];
    const missingRequired=assessment.missing.some(group=>group.some(term=>requiredConcepts[index]?.includes(term)));
    if(weak.includes(index)||!assessment.sufficient||!concepts[index].length||missingRequired)
      reasons.push('partial_concepts');
    if(!document || document.unmatchedFieldIndexes.some(applies) ||
       document.conditionEvidence?.some(c=>c.status==='unconfirmed' && applies(c.fieldIndex))) reasons.push('missing_fields');
    if(scopes[index]==='full')reasons.push('full_read_requested');
    const endIndex=target.results.findIndex(r=>same(r)&&r.verifiedEnd);
    if(scopes[index]==='end'){
      if(endIndex<0)reasons.push('unverified_end');
      else if(!evaluateBody([target.results[endIndex]],concepts[index],questions[index]).sufficient)
        reasons.push('check_end_context');
    }
    if(/미기재|기재되지|존재하지|빠진 항목|누락 여부|\b(absent|omitted|not mentioned)\b/iu.test(questions[index]))
      reasons.push('verify_absence');
    const fields=(document?.fieldCoverage??[]).filter(f=>applies(f.fieldIndex));
    for(const id of new Set(fields.map(f=>f.fieldIndex))){
      const excerpts=fields.filter(f=>f.fieldIndex===id);
      const lines=excerpts.flatMap(f=>{
        if(f.fieldLine && f.excerpt.includes(f.fieldLine) && target.results[f.resultIndex]?.text.includes(f.fieldLine))return [f.fieldLine];
        return f.clipped?[]:[f.excerpt];
      });
      if(!lines.length)reasons.push('check_clipped_context');
      const label=fieldsByName[id]?.label;
      // Qualifiers such as tax inclusion can be true without another number.
      // A separate quantity or version field still needs its own evidence.
      const qualifier=label && /포함\s*여부|제외\s*여부|\bincluded\b/iu.test(label);
      if(!qualifier && asksQuantity(questions[index]) && !lines.some(line=>/\d/u.test(line)))
        reasons.push('check_value');
      // Compare like units from the matching line. A used/total pair or a
      // date range represents one observation; neighboring fields do not.
      const byUnit=new Map<string,Set<string>>();
      const versions=new Set<string>();
      for(const line of lines){
        for(const match of line.matchAll(/(?:\bv(?:ersion)?|버전)\s*(\d+(?:\.\d+)+)/giu))versions.add(match[1]);
        const values=[...line.matchAll(/(\d+(?:[.,]\d+)*)\s*(영업일|일|분|년|개|시간|원|[kmgt]b\b|%|days?\b)/giu)];
        const pair=values.length===2 && /^\s*(?:\/|~|–|→)\s*$/.test(
          line.slice(values[0].index!+values[0][0].length,values[1].index));
        for(const m of values){
          const unit=m[2].toLowerCase();
          const set=byUnit.get(unit)??new Set<string>();
          set.add(pair?values.map(v=>v[1]).join('/'):m[1]);
          byUnit.set(unit,set);
        }
      }
      if(versions.size>1||[...byUnit.values()].some(values=>values.size>1))reasons.push('check_conflict');
    }
    if(target.identity?.status==='ambiguous_filename_match' && target.documents?.some(d=>
      d.fileId!==hit.fileId && !d.unmatchedFieldIndexes.some(applies) &&
      evaluateBody(target.results.filter(r=>r.fileId===d.fileId&&r.revision===d.revision),concepts[index],questions[index]).sufficient))
      reasons.push('verify_identity');
    return {index,reasons:[...new Set(reasons)],...(endIndex>=0?{endResultIndex:endIndex}:{})};
  });
  const gaps=checks.filter(c=>c.reasons.length);
  return {action:gaps.length?'verify_gaps':'answer_now',gaps,
    verifiedEnds:checks.flatMap(c=>c.endResultIndex===undefined?[]:[{index:c.index,resultIndex:c.endResultIndex}])};
}
