import {questionTerms} from './evidence-search.js';

type Field = {label:string; aliases:string[]};
type Passage = {fileId:string; revision:number; text:string; previewUrl:string; rankScore:number};

// Only expand concepts present in this target. A field shared by the whole
// comparison (e.g. a server version) need not apply to every document.
const vocabulary = [
  ['검색','retrieval','retriever'], ['생성','generation','generator'],
  ['평가','평가하다','evaluate','evaluation','metrics'], ['분리','별도','separate','separately','independently'],
  ['정확도','accuracy'], ['재현율','recall'], ['정밀도','precision'],
  ['복구','recovery','restore'], ['기간','period'], ['기한','deadline'], ['보존','보관','retention'],
  ['백업','backup'],['주기','매일','매주','매월','daily','weekly','monthly','frequency'],
  ['한도','limit'], ['간격','interval'], ['재시도','retry','retries'],
  ['납품','delivery'], ['재고','inventory','stock'], ['메모리','memory'],
  ['사용량','usage'], ['합계','총액','total'], ['부가세','VAT'], ['버전','version'],
  ['게이트웨이','gateway'], ['데이터베이스','database','db'],
].map(group=>group.map(s=>s.toLowerCase()));
const filler=new Set('the and for with how what when are from compare between 비교 문서 관련 내용 확인 실제 알려 알려줘 원문 자료 각각 기준 설명 대한 사업 질문 보고서'.split(' '));
const normalize=(s:string)=>s.normalize('NFC').toLowerCase().replace(/\s+/gu,' ').trim();
const spacedHangul=(text:string)=>text.replace(/(?<=[가-힣]) (?=[가-힣])/gu,'');
const quantity=/\d[\d,.]*\s*(?:원|개|일|영업일|주|년|개월|분|시간|건|명|%|[kmgt]b\b|days?\b|hours?\b|minutes?\b|units?\b|years?\b)|[₩$€]\s*\d|\d+\.\d+\.\d+/iu;
export const asksQuantity=(question:string)=>/(?:얼마|몇\s*[년개일분건명]|최소|최대|한도|사용량|총액|합계|버전|기한|기간|how many|how much|deadline|limit|version)/iu.test(question);
function matches(text:string,term:string){
  if(!term)return false;
  if(term==='db')return /(?:^|[^a-z0-9])db[0-9]*(?![a-z0-9])/.test(text);
  if(!/^[a-z0-9]+$/.test(term))return text.includes(term);
  return new RegExp('(?:^|[^a-z0-9])'+term+'(?:$|[^a-z0-9])').test(text);
}

export function comparisonConcepts(question:string,fields:Field[],clues:string[]=[],focused:Field[]=[]){
  const q=normalize(question);
  const concepts:string[][]=[];
  const add=(aliases:string[])=>{
    const group=[...new Set(aliases.map(normalize).filter(Boolean))];
    if(!group.length)return;
    const prior=concepts.find(c=>group.some(t=>c.includes(t)));
    if(prior)prior.push(...group.filter(t=>!prior.includes(t)));
    else concepts.push(group);
  };
  for(const field of focused)add([field.label,...field.aliases]);
  for(const field of fields){
    const terms=[field.label,...field.aliases].map(normalize);
    if(terms.some(t=>matches(q,t)))add(terms);
  }
  for(const group of vocabulary)if(group.some(t=>matches(q,t)))add(group);
  // Physical separation is evidence for a separate backup, but never for
  // unrelated uses of 'separate' (e.g. separate retrieval evaluation).
  if(/백업|backup/i.test(q)&&/분리|별도|separate/i.test(q))
    add(['별도','다른 장치','다른 장소','별도 매체','offsite','off-site','separate device']);
  // Duration qualifiers often appear on the next line of an extracted table.
  if(/보[존관]\s*기간|retention period/i.test(q))add(['보관 기간','보존 기간','보관','보존','기간','retention period']);
  if(/백업\s*주기|backup frequency/i.test(q))add(['백업 주기','주기','매일','매주','매월','backup frequency']);
  // Literal topic words help rank, but filenames and dates are not body requirements.
  const names=new Set(clues.flatMap(questionTerms));
  const words=questionTerms(q).filter(t=>!filler.has(t)&&!names.has(t)&&!/^\d+$/.test(t));
  if(!concepts.length)for(const word of words.slice(0,6))add([word]);
  return concepts.slice(0,10);
}

export function evaluateBody<T extends Passage>(hits:T[],concepts:string[][],question=''){
  const numeric=asksQuantity(question);
  const values=new Set<string>();
  const docs=new Map<string,Set<number>>();
  const rows=hits.map(hit=>{
    const body=normalize(hit.text);
    const compact=spacedHangul(body);
    const key=JSON.stringify([hit.fileId,hit.revision]);
    const covered=docs.get(key)??new Set<number>();
    const positions:number[]=[];
    let nearValue=false;
    if(body && hit.previewUrl) concepts.forEach((group,i)=>{
      const term=group.find(t=>matches(body,t) || (/[가-힣]/u.test(t) && compact.includes(spacedHangul(t))));
      if(!term)return;
      covered.add(i);
      const pos=compact.indexOf(spacedHangul(term));
      if(pos<0)return;
      positions.push(pos);
      if(numeric && quantity.test(compact.slice(Math.max(0,pos-55),pos+term.length+85))) {values.add(key);nearValue=true;}
    });
    docs.set(key,covered);
    const together=positions.length>=2 && Math.max(...positions)-Math.min(...positions)<=240;
    return {hit,covered,count:positions.length,together,nearValue};
  });
  const total=concepts.length;
  const bonuses=new Map<T,number>();
  for(const {hit,covered,count,together,nearValue} of rows){
    const bonus=total ? 0.26*count/total + 0.16*covered.size/total + (together?0.08:0) : 0;
    const valueScore=numeric && count ? (nearValue?0.36:-0.12) : 0;
    bonuses.set(hit,bonus+valueScore);
  }
  const [bestId,best]=[...docs.entries()].sort(([a,x],[b,y])=>
    (y.size+Number(values.has(b)))-(x.size+Number(values.has(a))))[0]??['',new Set<number>()];
  const missing=concepts.filter((_,i)=>!best.has(i));
  const sufficient=hits.some(h=>h.text.trim() && h.previewUrl) &&
    (!total || ((!numeric || values.has(bestId)) && best.size>=Math.min(total,Math.max(2,Math.ceil(total*0.7)))));
  return {bonuses,sufficient,missing,coverage:best.size};
}

export function expansionTerms(concepts:string[][],missing:string[][]){
  // Pass only tokenized values to the lexical filter. Do not interpolate
  // question text, aliases or document content in SQL.
  const groups=[...missing,...concepts.filter(c=>!missing.includes(c))];
  return [...new Set(groups.flatMap(g=>g.flatMap(questionTerms)))].slice(0,24);
}

// Use the same equivalences for the literal evidence check as for retrieval.
// Preserve field order so coverage indices always refer to the caller's schema.
export function evidenceFields(fields:Field[],groups:string[][]):Field[]{
  return fields.map(field=>{
    const words=[field.label,...field.aliases].map(normalize);
    const aliases=groups.filter(g=>g.some(term=>words.includes(term))).flat();
    return {label:field.label,aliases:[...new Set([...field.aliases,...aliases])]
      .filter(term=>normalize(term)!==words[0])};
  });
}
