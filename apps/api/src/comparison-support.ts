import {currentTitles, discoveryKey, titleKey, titleKeySql} from './title-match.js';
import type pg from 'pg';
import {z} from 'zod';
import {aiTree} from './drive-reads.js';
import {questionTerms,tokenAccess} from './evidence-search.js';
import {timed} from './mcp-timing.js';

export const comparisonFields = z.array(z.object({
  label:z.string().trim().min(1).max(60),
  aliases:z.array(z.string().trim().min(1).max(60)).max(4).default([]),
}).strict()).max(8).default([]);

export const targetHint = z.object({
  fileId:z.uuid().optional(),
  expectedRevision:z.number().int().min(0).optional(),
  requiredTitle:z.string().trim().min(3).max(180).regex(/[a-zA-Z가-힣]/).optional()
    .describe('Only a document or book title explicitly named by the user. Do not supply a topic.'),
  filenameTerms:z.array(z.string().trim().min(2).max(60)).min(2).max(4).optional(),
}).strict().refine(h=>!h.requiredTitle || (!h.fileId && !h.filenameTerms),'Use one title or other identity hints')
  .refine(h=>h.expectedRevision===undefined||!!h.fileId,'expectedRevision needs a verified fileId');

type Hint = z.infer<typeof targetHint>;
type Field = z.infer<typeof comparisonFields>[number];
type Identity = {fileId:string;name:string;path:string[];revision:number;storageId:number;registeredAt:string};
type Evidence = Identity & {text:string;previewUrl:string;start:number;segment:number;offset:number};

function normalizeFilename(value:string) {
  return value.normalize('NFC').toLowerCase().replace(/[\s.:()/_-]+/gu,'');
}
const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
type FilenameRule = {pattern:string}|{literal:string};

// Numeric identities must be matched on the original filename, not a
// concatenation of digits. For example, v1 must never select v10, and
// separated calendar dates must not collapse into ambiguous unpadded dates.
export function filenameRule(value:string):FilenameRule|undefined {
  const raw=value.trim().normalize('NFC').toLowerCase();
  const date=raw.match(/^(\d{4})[.\/\-년\s]+(\d{1,2})[.\/\-월\s]+(\d{1,2})일?$/u)
    ?? raw.match(/^(\d{4})(\d{2})(\d{2})$/u);
  if(date){
    const [,year,month,day]=date;
    const y=Number(year),m=Number(month),d=Number(day);
    const check=new Date(Date.UTC(y,m-1,d));
    if(y<1900||y>2099||check.getUTCFullYear()!==y||check.getUTCMonth()!==m-1||check.getUTCDate()!==d)
      return undefined;
    const mm=String(m).padStart(2,'0'),dd=String(d).padStart(2,'0');
    const monthPart=m<10?'0?'+m:mm,dayPart=d<10?'0?'+d:dd;
    const separated=year+'[./_년\\s-]+'+monthPart+'[./_월\\s-]+'+dayPart+'일?';
    return {pattern:'(^|[^0-9])('+separated+'|'+year+mm+dd+'|'+year.slice(2)+mm+dd+')([^0-9]|$)'};
  }
  const version=raw.match(/^(v(?:er)?\s*)?(\d+(?:\.\d+)+)$/i)??raw.match(/^(v(?:er)?\s*)(\d+)$/i);
  if(version){
    const prefix=version[1]?'v(?:er)?\\s*':'(?:v(?:er)?\\s*)?';
    const digits=escapeRegex(version[2]);
    return {pattern:'(^|[^a-z0-9.])'+prefix+digits+'($|[^a-z0-9.\\-+]|\\.[a-z]+$)'};
  }
  if(/[0-9]/.test(raw)&&/[^\x20-\x7e]/.test(raw)) return undefined;
  if(/^[\x20-\x7e]+$/.test(raw)){
    const tokens=raw.split(/\s+/).map(escapeRegex).join('[\\s_-]*');
    if(!/[a-z0-9]/.test(raw))return undefined;
    return {pattern:'(^|[^a-z0-9])'+tokens+'([^a-z0-9]|$)'};
  }
  const literal=normalizeFilename(raw);
  return literal?{literal}:undefined;
}

export async function resolveComparisonTarget(db:pg.Pool,space:number,hash:string,hint?:Hint){
  if(hint?.fileId) return {status:'specified' as const,fileId:hint.fileId,expectedRevision:hint.expectedRevision};
  if(hint?.requiredTitle){
    // A named work is a constraint, not a fuzzy topic. Permit a subtitle and
    // author suffix but not a different version or a longer word.
    const words=hint.requiredTitle.normalize('NFC').toLowerCase().replace(/['’‘ʼ＇]/gu,'')
      .replace(/^the\s+/,'').trim().split(/[\s_]+/u).map(escapeRegex);
    const pattern='^(the )?'+words.join(' ')+'($| *:| +[–—-] | by |[.](pdf|epub|docx?|hwp[x]?|txt|pptx?|xlsx?|md)$)';
    const {rows}=await timed('identity_lookup',()=>db.query<Identity>(aiTree+`,
      permitted AS (${tokenAccess('$3')})
      SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
        f.storage_id AS "storageId",f.reg_dt AS "registeredAt"
      FROM tree f WHERE f.s3_objt_key IS NOT NULL
        AND EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
        AND EXISTS (SELECT FROM (SELECT f.artcl_nm AS title UNION ALL ${currentTitles('f')}) names
          WHERE regexp_replace(translate(lower(normalize(names.title,NFC)),'''’‘ʼ＇',''),'[[:space:]_]+',' ','g') ~ $2)
      ORDER BY f.artcl_idntfr LIMIT 4`,[space,pattern,hash]));
    if(rows.length===1) return {status:'specified_title' as const,fileId:rows[0].fileId,
      expectedRevision:rows[0].revision,candidates:rows};
    return {status:rows.length?'title_ambiguous' as const:'title_not_found' as const,
      candidates:rows.slice(0,3),moreCandidates:rows.length>3};
  }
  if(!hint?.filenameTerms) return {status:'unscoped' as const};
  const phrase=hint.filenameTerms.map(titleKey).join('');
  const terms=hint.filenameTerms.map(term=>{
    const rule=filenameRule(term);
    if(!rule) return undefined;
    const key=discoveryKey(term);
    if(!key) return rule;
    const words=term.trim().split(/[\s.:()/_–—-]+/u).map(titleKey).filter(Boolean);
    const wordPattern='(^|[^a-z0-9])'+words.map(escapeRegex).join(' ?')+'([^a-z0-9]|$)';
    return {...rule,key,wordPattern};
  });
  if(terms.some(rule=>!rule)||new Set(terms.map(rule=>rule && 'key' in rule ? rule.key : JSON.stringify(rule))).size<2)
    return {status:'unscoped' as const};
  // Search only accessible, active files; require every distinct hint and
  // select a file only when the authorized filename match is unique.
  const {rows}=await timed('identity_lookup',()=>db.query<Identity>(aiTree+`,
    permitted AS (${tokenAccess('$3')})
    SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
      f.storage_id AS "storageId",f.reg_dt AS "registeredAt"
    FROM tree f
    WHERE f.s3_objt_key IS NOT NULL
      AND EXISTS(SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
      AND EXISTS (
        SELECT FROM (SELECT f.artcl_nm AS title UNION ALL ${currentTitles('f')}) names
        CROSS JOIN LATERAL (SELECT lower(normalize(names.title,NFC)) AS raw,
          lower(regexp_replace(normalize(names.title,NFC),'([a-z])([A-Z]{2,})','\\1 \\2','g')) AS separated) n
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($2::jsonb) AS hints(rule)
          WHERE NOT (CASE WHEN hints.rule ? 'pattern' THEN n.raw ~ (hints.rule->>'pattern') OR n.separated ~ (hints.rule->>'pattern')
            ELSE strpos(regexp_replace(n.raw,'[[:space:].:()/_-]+','','g'),hints.rule->>'literal')>0 END
            OR (hints.rule ? 'wordPattern' AND ${titleKeySql('n.raw',true)} ~ (hints.rule->>'wordPattern'))))
      )
    ORDER BY strpos(${titleKeySql('f.artcl_nm')},$4)>0 DESC,f.artcl_idntfr LIMIT 7`,
    [space,JSON.stringify(terms),hash,phrase]));
  if(rows.length===1) return {status:'unique_filename_match' as const,fileId:rows[0].fileId,
    expectedRevision:rows[0].revision,candidates:rows};
  return {status:rows.length?'ambiguous_filename_match' as const:'no_filename_match' as const,
    candidates:rows.slice(0,6),moreCandidates:rows.length>6};
}

const normalizedText=(value:string)=>value.normalize('NFC').toLowerCase();
function containsAlias(line:string,alias:string){
  const text=normalizedText(line),term=normalizedText(alias);
  // Avoid treating JavaScript or a related acronym as a match for Java.
  if(/^[a-z0-9]+$/i.test(term)){
    const words:string[]=text.match(/[a-z0-9]+/g)??[];
    return words.includes(term);
  }
  return text.includes(term);
}

function bestExcerpt(text:string,field:Field) {
  const aliases=[field.label,...field.aliases];
  const lines=text.split('\n');
  let best:{score:number;excerpt:string;clipped:boolean}|undefined;
  for(const [index,line] of lines.entries()){
    const alias=aliases.find(term=>containsAlias(line,term));
    if(!alias) continue;
    const context=lines.slice(Math.max(0,index-1),index+3).join('\n');
    // Prefer literal matches accompanied by values, versions or qualifications.
    const score=(/\d/.test(line)?3:0)+(/\d/.test(context)?1:0)+
      (/(?:이상|이하|미만|초과|제외|필수|선택|최소|최대|조건|\bmust\b|\bunless\b|\bonly\b)/iu.test(context)?1:0);
    if(best&&best.score>=score) continue;
    const previous=index>0?lines[index-1]+'\n':'';
    const rawIndex=previous.length+Math.max(0,line.toLowerCase().indexOf(alias.toLowerCase()));
    // The full result stays available for citation. Use a bounded literal excerpt,
    // indicate clipping, and anchor on the matched line rather than an earlier hit.
    const start=Math.max(0,Array.from(context.slice(0,rawIndex)).length-55);
    const chars=Array.from(context);
    const excerpt=chars.slice(start,start+260).join('').trim();
    if(!containsAlias(excerpt,alias))continue;
    best={score,excerpt,clipped:start>0||start+260<chars.length};
  }
  return best;
}

// Keep different file IDs even when filenames or dates look alike. A file
// revision is content history for this ID; filename version strings are clues.
export function describeComparisonEvidence(results:Evidence[],fields:Field[]){
  const groups=new Map<string,{identity:Identity;hits:{index:number;hit:Evidence}[]}>();
  results.forEach((hit,index)=>{
    const key=JSON.stringify([hit.fileId,hit.revision]);
    const group=groups.get(key)??{identity:{fileId:hit.fileId,name:hit.name,path:hit.path,revision:hit.revision,
      storageId:hit.storageId,registeredAt:hit.registeredAt},hits:[]};
    group.hits.push({index,hit});groups.set(key,group);
  });
  return {
    requestedFields:fields.map(field=>field.label),
    documents:[...groups.values()].map(({identity,hits})=>{
      const covered=fields.flatMap((field,fieldIndex)=>{
        const candidates=hits.flatMap(({index,hit})=>{
          const match=bestExcerpt(hit.text,field);
          return match?[{fieldIndex,resultIndex:index,excerpt:match.excerpt,clipped:match.clipped,score:match.score}]:[];
        }).sort((a,b)=>b.score-a.score||a.resultIndex-b.resultIndex);
        const chosen=candidates.filter((candidate,index)=>candidates.findIndex(other=>other.excerpt===candidate.excerpt)===index).slice(0,2);
        return chosen.map(({score:_score,...match})=>match);
      });
      return {...identity,resultIndexes:hits.map(h=>h.index),fieldCoverage:covered,
        unmatchedFieldIndexes:fields.flatMap((_field,fieldIndex)=>covered.some(m=>m.fieldIndex===fieldIndex)?[]:[fieldIndex])};
    }),
  };
}

// Keep results and literal citations together. A document can cover a field
// across several passages, but one repeated field must not monopolize the budget.
export function selectComparisonPassages<T extends Evidence & {rankScore:number}>(
  hits:T[],fields:Field[],limit:number,question='',
) {
  const terms=questionTerms(question);
  const candidates=hits.filter(hit=>hit.text.trim() && hit.previewUrl).map(hit=>{
    const matches=fields.map(field=>bestExcerpt(hit.text,field));
    const termsFound=terms.filter(term=>containsAlias(hit.text,term)).length;
    const score=hit.rankScore + 0.1*termsFound/Math.max(1,terms.length);
    return {hit,matches,score};
  });
  const selected:T[]=[];
  const sources=new Set<string>(),covered=new Set<number>();
  while(candidates.length && selected.length<limit){
    let best=-1,highest=-Infinity;
    candidates.forEach(({hit,matches,score},i)=>{
      const coverage=matches.reduce((total,m,j)=>total+(m ? (1+m.score/5)*(covered.has(j)?0.25:1) : 0),0);
      const relevance=score + 0.15*coverage/Math.max(1,fields.length);
      // Favor a second source only among topically competitive passages.
      const value=relevance + (sources.size===1 && !sources.has(hit.fileId) ? 0.14 : 0);
      if(value>highest){best=i;highest=value;}
    });
    if(best<0) break;
    const {hit,matches}=candidates.splice(best,1)[0];
    sources.add(hit.fileId);
    matches.forEach((m,i)=>{if(m) covered.add(i);});
    selected.push(hit);
  }
  return selected;
}

// Search at most four targets with five results each. Reserve a distinct file for
// each target when the alternatives are close; never pair two pages of one file.
export function comparisonSources(targets:ReadonlyArray<{
  results:ReadonlyArray<{fileId:string;rankScore:number;text:string;previewUrl:string}>;
}>) {
  const used=new Set<string>();
  const path:(number|null)[]=[];
  let best:(number|null)[]=[],count=-1,cost=Infinity;
  function assign(index:number,penalty:number) {
    if(index===targets.length){
      if(used.size>count || (used.size===count && penalty<cost)){
        best=[...path];count=used.size;cost=penalty;
      }
      return;
    }
    const {results}=targets[index];
    results.forEach((hit,i)=>{
      if(!hit.text.trim() || !hit.previewUrl || used.has(hit.fileId)) return;
      const gap=Math.max(0,results[0].rankScore-hit.rankScore);
      if(gap>0.14)return;
      used.add(hit.fileId);path.push(i);
      assign(index+1,penalty+gap+i*0.01);
      path.pop();used.delete(hit.fileId);
    });
    path.push(null);
    assign(index+1,penalty);
    path.pop();
  }
  assign(0,0);
  return {primaryResultIndexes:best,missingEvidence:best.flatMap((value,index)=>value===null?[index]:[])};
}
