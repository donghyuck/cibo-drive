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
  verification:z.enum(['facts','end','full']).optional()
    .describe('Use end to confirm a rule at the end of the source, full for an explicitly requested complete reading.'),
  concepts:comparisonFields.optional().describe('Core body concepts for this target only, including synonyms in source languages. Omit names used solely to identify the document.'),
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

function selector(hint:Hint|null|undefined,index:number) {
  if(hint?.fileId) return undefined;
  if(hint?.requiredTitle){
    // A named work is a constraint, not a fuzzy topic. Permit a subtitle and
    // author suffix but not a different version or a longer word.
    const words=hint.requiredTitle.normalize('NFC').toLowerCase().replace(/['’‘ʼ＇]/gu,'')
      .replace(/^the\s+/,'').trim().split(/[\s_]+/u).map(escapeRegex);
    const pattern='^(the )?'+words.join(' ')+'($| *:| +[–—-] | by |[.](pdf|epub|docx?|hwp[x]?|txt|pptx?|xlsx?|md)$)';
    return {index,pattern};
  }
  if(!hint?.filenameTerms)return undefined;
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
    return undefined;
  return {index,terms,phrase};
}

// Resolve all title clues in a single authorized snapshot. Compute expensive
// title normalization once per file, not once per term per comparison target.
export async function resolveComparisonTargets(db:pg.Pool,space:number,hash:string,hints:(Hint|null|undefined)[]){
  const selectors=hints.map(selector);
  const active=selectors.filter(Boolean);
  const rows=active.length ? (await timed('identity_lookup',()=>db.query<Identity & {idx:number}>({name:'comparison-titles-v1',text:aiTree+`,
    permitted AS (${tokenAccess('$3')}),
    names AS MATERIALIZED (
      SELECT f.artcl_idntfr AS id,n.raw,n.separated,
        ${titleKeySql('n.raw',true)} AS word_key,
        regexp_replace(n.raw,'[[:space:].:()/_-]+','','g') AS compact
      FROM tree f CROSS JOIN LATERAL (SELECT f.artcl_nm AS title UNION ALL ${currentTitles('f')}) titles
      CROSS JOIN LATERAL (SELECT lower(normalize(titles.title,NFC)) AS raw,
        lower(regexp_replace(normalize(titles.title,NFC),'([a-z])([A-Z]{2,})','\\1 \\2','g')) AS separated) n
      WHERE f.s3_objt_key IS NOT NULL
        AND EXISTS(SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
    )
    SELECT q.index AS idx,matched.*
    FROM jsonb_to_recordset($2::jsonb) q(index int,pattern text,terms jsonb,phrase text)
    CROSS JOIN LATERAL (
      SELECT f.artcl_idntfr AS "fileId",f.artcl_nm AS name,f.path,f.cn_ver_no AS revision,
        f.storage_id AS "storageId",f.reg_dt AS "registeredAt"
      FROM tree f JOIN (
        SELECT DISTINCT n.id FROM names n
        WHERE CASE WHEN q.pattern IS NOT NULL THEN
          regexp_replace(translate(n.raw,'''’‘ʼ＇',''),'[[:space:]_]+',' ','g') ~ q.pattern
        ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(q.terms) AS hints(rule)
          WHERE NOT (CASE WHEN hints.rule ? 'pattern' THEN n.raw ~ (hints.rule->>'pattern') OR n.separated ~ (hints.rule->>'pattern')
            ELSE strpos(n.compact,hints.rule->>'literal')>0 END
            OR (hints.rule ? 'wordPattern' AND n.word_key ~ (hints.rule->>'wordPattern'))))
        END
      ) matches ON matches.id=f.artcl_idntfr
      ORDER BY strpos(${titleKeySql('f.artcl_nm')},q.phrase)>0 DESC,f.artcl_idntfr LIMIT 7
    ) matched`,values:[space,JSON.stringify(active),hash]}))).rows : [];
  return hints.map((hint,index)=>{
    if(hint?.fileId)return {status:'specified' as const,fileId:hint.fileId,expectedRevision:hint.expectedRevision};
    if(!selectors[index])return {status:'unscoped' as const};
    const found=rows.filter(r=>r.idx===index).map(({idx,...r})=>r);
    if(found.length===1)return {status:hint?.requiredTitle?'specified_title' as const:'unique_filename_match' as const,
      fileId:found[0].fileId,expectedRevision:found[0].revision,candidates:found};
    if(hint?.requiredTitle)return {status:found.length?'title_ambiguous' as const:'title_not_found' as const,
      candidates:found.slice(0,3),moreCandidates:found.length>3};
    return {status:found.length?'ambiguous_filename_match' as const:'no_filename_match' as const,
      candidates:found.slice(0,6),moreCandidates:found.length>6};
  });
}

const normalizedText=(value:string)=>value.normalize('NFC').toLowerCase();
function containsAlias(line:string,alias:string){
  const text=normalizedText(line),term=normalizedText(alias);
  // Avoid treating JavaScript or a related acronym as a match for Java.
  if(/^[a-z0-9]+$/i.test(term)){
    const words:string[]=text.match(/[a-z0-9]+/g)??[];
    return words.includes(term);
  }
  if(/^[가-힣]+$/.test(term))return text.replace(/(?<=[가-힣])\s+(?=[가-힣])/gu,'').includes(term);
  return text.includes(term);
}

function bestExcerpt(text:string,field:Field) {
  const aliases=[field.label,...field.aliases];
  const lines=text.split('\n');
  let best:{score:number;excerpt:string;clipped:boolean;fieldLine?:string}|undefined;
  for(const [index,line] of lines.entries()){
    const alias=aliases.find(term=>containsAlias(line,term));
    if(!alias) continue;
    const context=lines.slice(Math.max(0,index-1),index+3).join('\n');
    // Prefer literal matches accompanied by values, versions or qualifications.
    const score=(/\d/.test(line)?3:0)+(/\d/.test(context)?1:0)+
      (/(?:이상|이하|미만|초과|제외|필수|선택|최소|최대|조건|\bmust\b|\bunless\b|\bonly\b)/iu.test(context)?1:0);
    if(best&&best.score>=score) continue;
    const previous=index>0?lines[index-1]+'\n':'';
    const spaced=/^[가-힣]+$/.test(alias) ? new RegExp([...alias].join('\\s*'),'u') : undefined;
    const at=spaced ? line.search(spaced) : line.toLowerCase().indexOf(alias.toLowerCase());
    const rawIndex=Array.from(previous+line.slice(0,Math.max(0,at))).length;
    // The full result stays available for citation. Use a bounded literal excerpt,
    // indicate clipping, and anchor on the matched line rather than an earlier hit.
    const start=Math.max(0,Array.from(context.slice(0,rawIndex)).length-55);
    const chars=Array.from(context);
    let excerpt=chars.slice(start,start+260).join('').trim();
    if(!containsAlias(excerpt,alias))continue;
    // A shortened context window need not mean the field line itself was cut.
    // For prose only accept a complete literal sentence inside the excerpt.
    // A bare fragment ending at a chunk boundary still needs verification.
    let fieldLine=excerpt.includes(line.trim()) ? line.trim()
      : line.split(/(?<=[.!?。])\s+/u).find(sentence=>
          /[.!?。]$/u.test(sentence) && containsAlias(sentence,alias) && Array.from(sentence).length<=260);
    if(/^(보관|보존)$/.test(line.trim()) && /\d+\s*(일|주|개월|년)\s*$/.test(lines[index-1]??'')){
      const pair=lines[index-1]+'\n'+line;
      if(Array.from(pair).length<=260)fieldLine=pair;
    }
    if(fieldLine && !excerpt.includes(fieldLine))excerpt=fieldLine;
    best={score,excerpt,clipped:start>0||start+260<chars.length,
      ...(fieldLine && excerpt.includes(fieldLine)?{fieldLine}:{})};
  }
  return best;
}

// Keep different file IDs even when filenames or dates look alike. A file
// revision is content history for this ID; filename version strings are clues.
// Bind each literal to its own result. A shared chapter label is not a citation key.
// These are candidates, never a semantic judgment about what the text proves.
type MatchedHit = {index:number;hit:Evidence;matches:ReturnType<typeof bestExcerpt>[]};
function conditionEvidence(hits:MatchedHit[], fields:Field[]) {
  const candidates=hits.map(({index,hit,matches})=>{
    const lines=fields.map((field,i)=>{
      const line=matches[i]?.fieldLine;
      if(!line || !hit.previewUrl || !hit.text.includes(line) || /[?？]$/u.test(line))return;
      const title=normalizedText(line).replace(/[\s:：.]+$/u,'');
      if([field.label,...field.aliases].some(t=>normalizedText(t)===title))return;
      return line;
    });
    return {index,hit,lines,count:lines.filter(Boolean).length};
  }).sort((a,b)=>b.count-a.count || a.index-b.index);
  return fields.map(({label},fieldIndex)=>{
    const source=candidates.find(c=>c.lines[fieldIndex]);
    return source ? {fieldIndex,label,status:'candidate' as const,quote:source.lines[fieldIndex]!,
      resultIndex:source.index,previewUrl:source.hit.previewUrl}
      : {fieldIndex,label,status:'unconfirmed' as const};
  });
}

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
      const matched=hits.map(({index,hit})=>({index,hit,matches:fields.map(field=>bestExcerpt(hit.text,field))}));
      const covered=fields.flatMap((_field,fieldIndex)=>{
        const candidates=matched.flatMap(({index,matches})=>{
          const match=matches[fieldIndex];
          return match?[{fieldIndex,resultIndex:index,...match}]:[];
        }).sort((a,b)=>b.score-a.score||a.resultIndex-b.resultIndex);
        const chosen=candidates.filter((candidate,index)=>candidates.findIndex(other=>other.excerpt===candidate.excerpt)===index).slice(0,2);
        return chosen.map(({score:_score,...match})=>match);
      });
      return {...identity,resultIndexes:hits.map(h=>h.index),fieldCoverage:covered,
        ...(fields.length>1?{conditionEvidence:conditionEvidence(matched,fields)}:{}),
        unmatchedFieldIndexes:fields.flatMap((_field,fieldIndex)=>covered.some(m=>m.fieldIndex===fieldIndex)?[]:[fieldIndex])};
    }),
  };
}

// Keep results and literal citations together. A document can cover a field
// across several passages, but one repeated field must not monopolize the budget.
export function selectComparisonPassages<T extends Evidence & {rankScore:number}>(
  hits:T[],fields:Field[],limit:number,question='',bonuses?:ReadonlyMap<T,number>,
) {
  const terms=questionTerms(question);
  const seen=new Set<string>();
  const candidates=hits.filter(hit=>{
    if(!hit.text.trim() || !hit.previewUrl)return false;
    const key=JSON.stringify([hit.fileId,hit.revision,hit.text.trim()]);
    if(seen.has(key))return false;
    seen.add(key);
    return true;
  }).map(hit=>{
    const matches=fields.map(field=>bestExcerpt(hit.text,field));
    const termsFound=terms.filter(term=>containsAlias(hit.text,term)).length;
    const score=hit.rankScore + (bonuses?.get(hit)??0) + 0.1*termsFound/Math.max(1,terms.length);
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
