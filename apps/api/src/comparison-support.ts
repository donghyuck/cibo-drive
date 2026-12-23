import {currentTitles, discoveryKey, titleKey, titleKeySql} from './title-match.js';
import type pg from 'pg';
import {z} from 'zod';
import {aiTree} from './drive-reads.js';
import {tokenAccess} from './evidence-search.js';
import {timed} from './mcp-timing.js';

export const comparisonFields = z.array(z.object({
  label:z.string().trim().min(1).max(60),
  aliases:z.array(z.string().trim().min(1).max(60)).max(4).default([]),
}).strict()).max(8).default([]);

export const targetHint = z.object({
  fileId:z.uuid().optional(),
  expectedRevision:z.number().int().min(0).optional(),
  filenameTerms:z.array(z.string().trim().min(2).max(60)).min(2).max(4).optional(),
}).strict().refine(h=>h.expectedRevision===undefined||!!h.fileId,'expectedRevision needs a verified fileId');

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
  if(!hint?.filenameTerms) return {status:'unscoped' as const};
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
        CROSS JOIN LATERAL (SELECT lower(normalize(names.title,NFC)) AS raw) n
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($2::jsonb) AS hints(rule)
          WHERE NOT (CASE WHEN hints.rule ? 'pattern' THEN n.raw ~ (hints.rule->>'pattern')
            ELSE strpos(regexp_replace(n.raw,'[[:space:].:()/_-]+','','g'),hints.rule->>'literal')>0 END
            OR (hints.rule ? 'wordPattern' AND ${titleKeySql('n.raw',true)} ~ (hints.rule->>'wordPattern'))))
      )
    ORDER BY f.artcl_idntfr LIMIT 4`,[space,JSON.stringify(terms),hash]));
  if(rows.length===1) return {status:'unique_filename_match' as const,fileId:rows[0].fileId,
    expectedRevision:rows[0].revision,candidates:rows};
  return {status:rows.length?'ambiguous_filename_match' as const:'no_filename_match' as const,
    candidates:rows.slice(0,3),moreCandidates:rows.length>3};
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

// Prioritize passages containing the requested facts. Preserve source identity
// and reserve space for the strongest two documents.
export function selectComparisonPassages<T extends Evidence & {rankScore:number}>(
  hits:T[],fields:Field[],limit:number,
) {
  const ranked=hits.map(hit=>{
    const excerpts=fields.map(field=>bestExcerpt(hit.text,field));
    const coverage=excerpts.reduce((sum,match)=>sum+(match ? 1+match.score/5 : 0),0);
    // Limit the bonus: a generic field name must not override topical relevance.
    const score=hit.rankScore + 0.15*coverage/Math.max(1,fields.length);
    return {hit,score};
  }).sort((a,b)=>b.score-a.score);
  const first:T[]=[];
  const seen=new Set<string>();
  for(const {hit} of ranked){
    const key=JSON.stringify([hit.fileId,hit.revision]);
    if(!seen.has(key)) first.push(hit);
    seen.add(key);
  }
  // Keep the strongest two sources visible without crowding out a second
  // required fact from the same source with weak hits from unrelated files.
  const leading=first.slice(0,2);
  return [...leading,...ranked.map(r=>r.hit).filter(hit=>!leading.includes(hit))].slice(0,limit);
}
