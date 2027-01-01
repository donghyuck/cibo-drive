import { measure } from './transfer.js';
import {randomBytes,createHmac} from 'node:crypto';
import {listAiFolder,listFolder} from './drive-reads.js';
import {createMcpFolder} from './mcp-write.js';
import {z} from 'zod';
import {extname} from 'node:path';
import type {Settings} from './drive.js';
import {HttpError,nameOf} from './drive-db.js';
import {createEntry,sha256} from './drive-create.js';
import {info,raw,persist} from './dot-files.js';
import {requireEntryRootPermission} from './root-access.js';
import {tokenAccess} from './evidence-search.js';
import {mybox} from './mybox.js';

type User={id:string;space_id:number};
const field=z.string().min(1).max(512);
export const endpoint=z.object({provider:z.enum(['google','onedrive','mybox']),drive:z.uuid(),root:field});
export const input=endpoint.extend({
 direction:z.enum(['to_team','to_personal']),team:z.uuid(),personal:field,
 name:z.string().min(1).max(200).optional(),overwriteToken:z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();
type Point=z.infer<typeof endpoint>;
type Copy=z.infer<typeof input>;
export const limit=8*1024**2;
export function size(n:number|null){
 if(!n||n<0||n>limit)throw new HttpError(413,'1바이트부터 8 MiB까지 복사할 수 있습니다.');
}
export function stale():never{throw new HttpError(409,'파일 또는 연결 정보가 변경됐습니다. 다시 확인하세요.')}
export function deny():never{throw new HttpError(403,'선택한 폴더의 복사 권한을 확인하세요.')}
const confirmationKey=randomBytes(32);
type Access={
 mkdir:(name:string,check:()=>Promise<void>)=>Promise<string>;
 read:()=>Promise<{name:string;data:Buffer}>;
 save:(name:string,data:Buffer,check:()=>Promise<void>,replace:(id:string,version:string)=>boolean,overwrite:boolean)=>Promise<{id?:string}|null>;
 list:(folder:string,cursor?:string)=>Promise<Record<string,unknown>>;
};
type Provider=(user:User,p:Point,item:string)=>Promise<Access>;
const services=new WeakMap<Settings,Provider>();
export function registerCopy(settings:Settings,service:Provider){services.set(settings,service)}
const grants=new Map<string,{until:number;name:string;point:Point;account:string;space:number}>();
const key=(u:User,p:Point)=>JSON.stringify([u.id,u.space_id,p.provider,p.drive,p.root]);
export function grant(u:User,p:Point,name:string,enable:boolean){
 const id=key(u,p);
 const until=enable?Date.now()+1800000:0;
 if(enable)grants.set(id,{until,name,point:p,account:u.id,space:u.space_id});else grants.delete(id);
 return {until};
}
export function active(u:User,p:Point){return (grants.get(key(u,p))?.until??0)>Date.now()}
async function auth(s:Settings,u:User,hash:string,p?:Point,write=false,external=false,edit=false){
 const a=(await s.db.query(tokenAccess('$1'),[hash])).rows[0];
 if(!a||a.status!=='active'||a.member!==u.id||a.space!==u.space_id||
    (write&&!a.writable)||(edit&&!a.editable)||!a.service_scopes?.includes('storage:read')||
    (external&&!a.service_scopes.includes('storage:write')))deny();
 if(p&&p.provider!=='mybox'&&!active(u,p))deny();
}
export async function copyRoots(s:Settings,u:User,hash:string){
 await auth(s,u,hash);
 const roots=[];
 for(const [k,g] of grants){
   if(g.until<=Date.now()){grants.delete(k);continue}
   if(g.account===u.id&&g.space===u.space_id)roots.push({...g.point,name:g.name,until:g.until});
 }
 for(const f of await mybox(s).list(u))roots.push({...f,provider:'mybox'});
 return {roots};
}
export async function browseCopy(s:Settings,u:User,hash:string,p:Point,folder:string,cursor?:string){
 await auth(s,u,hash,p);
 if(p.provider==='mybox')return mybox(s).browse(u,{drive:p.drive,root:p.root,folder,cursor});
 const page=await (await services.get(s)!(u,p,folder)).list(folder,cursor);
 await auth(s,u,hash,p);
 return page;
}
let occupied=false;
export async function copyFile(s:Settings,u:User,args:Copy,hash?:string,attachment?:{name:string;data:Buffer}){
 return measure('copy',()=>copyOriginal(s,u,args,hash,attachment));
}
async function copyOriginal(s:Settings,u:User,args:Copy,hash?:string,attachment?:{name:string;data:Buffer}){
 if(occupied)throw new HttpError(429,'다른 파일을 복사 중입니다. 잠시 후 다시 시도하세요.');
 occupied=true;
 try{
 const a=input.parse(args),inward=a.direction==='to_team',box=mybox(s);
 const check=async()=>{
   if(hash)await auth(s,u,hash,a,true,!inward,!!a.overwriteToken);
   if(!attachment)await requireEntryRootPermission(s.db,u,a.team,inward?(a.overwriteToken?'update':'create'):'read');
 };
 await check();
 const adapter=a.provider==='mybox'?null:await services.get(s)!(u,a,a.personal);
 async function teamFile(){
   if(hash)return info(s.db,u.space_id,hash,a.team);
   const r=(await s.db.query('SELECT artcl_nm AS name,file_sz::float8 AS size,file_sha256 AS hash,s3_objt_key AS key,storage_id,true AS original_ok FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL',[a.team,u.space_id])).rows[0];
   if(!r)deny();return r;
 }
 async function source(){
   if(attachment)return attachment;
   if(!inward){const row=await teamFile();return {name:row.name as string,data:await raw(s,row)}}
   if(adapter)return adapter.read();
   const ticket=hash?await box.pin(u,{drive:a.drive,root:a.root,item:a.personal}):undefined;
   const r=await box.bytes(u,a.drive,a.root,a.personal,!!hash,ticket);
   return {name:r.file.name,data:r.data};
 }
 const file=await source(),name=nameOf(a.name??file.name),data=file.data;
 size(data.length);
 if(extname(name).toLowerCase()!==extname(file.name).toLowerCase())throw new HttpError(400,'원본 확장자를 유지하세요.');
 const checksum=sha256(data);
 let token:string|undefined;
 const replace=(id:string,version:string)=>{
   token=createHmac('sha256',confirmationKey).update(JSON.stringify([key(u,a),a.direction,a.team,a.personal,name,checksum,id,version])).digest('hex');
   if(!a.overwriteToken)return false;
   if(a.overwriteToken!==token)stale();
   return true;
 };
 const conflict=()=>({copied:false,name,overwriteToken:token,reason:'같은 이름의 파일이 있습니다. 덮어쓰려면 확인이 필요합니다.'});
 const result={copied:true,name,size:data.length,sha256:checksum,overwritten:!!a.overwriteToken};
 await check();
 if(inward){
   if(hash){const folder=await info(s.db,u.space_id,hash,a.team);if(folder.key||(!a.overwriteToken&&!folder.create_ok))deny()}
   const existing=(await s.db.query('SELECT artcl_idntfr AS id,cn_ver_no AS revision,file_sha256 AS hash,s3_objt_key AS key FROM doc_artcl WHERE up_artcl_idntfr=$1 AND doc_space_idntfr=$2 AND artcl_nm=$3 AND del_grp_idntfr IS NULL',[a.team,u.space_id,name])).rows[0];
   if(existing){
     if(!existing.key)stale();
     if(hash){const target=await info(s.db,u.space_id,hash,existing.id);if(a.overwriteToken&&!target.update_ok)deny()}
     if(!replace(existing.id,String(existing.revision)))return conflict();
   }else if(a.overwriteToken)stale();
   if(hash){
     const saved=await persist(s,u.space_id,hash,a.team,name,data,existing?{fileId:existing.id,parentId:a.team,name,revision:existing.revision,sha256:existing.hash}:undefined,undefined,true);
     return {...result,fileId:saved.fileId,revision:saved.revision};
   }
   const saved=await createEntry(s,u,a.team,name,data,undefined,existing?{id:existing.id,revision:existing.revision}:undefined,undefined,true);
   return {...result,fileId:saved.id};
 }
 const recheck=async()=>{
   await check();if(attachment)return;const r=await teamFile();
   if(!r.original_ok||r.name!==file.name||r.hash!==checksum)stale();
 };
 if(adapter){
   const saved=await adapter.save(name,data,recheck,replace,!!a.overwriteToken);
   if(!saved)return conflict();
   if(a.overwriteToken&&!token)stale();
   return {...result,fileId:saved.id};
 }
 if(a.overwriteToken)throw new HttpError(409,'MYBOX는 새 이름으로 복사하세요.');
 const pin=hash?await box.pin(u,{drive:a.drive,root:a.root,parent:a.personal,name}):undefined;
 await recheck();
 await box.create(u,a.drive,a.root,a.personal,name,data,hash?recheck:undefined,pin?.version);
 return result;
 }finally{occupied=false}
}

export const group=input.omit({overwriteToken:true,name:true}).extend({items:z.array(field).min(1).max(20)});
type Entry={id:string;name:string;folder:boolean;size:number|null};
export async function copyGroup(s:Settings,u:User,a:z.infer<typeof group>,hash?:string){
 const inward=a.direction==='to_team',box=mybox(s),p=endpoint.parse(a);
 const verify=async()=>{
   if(hash)await auth(s,u,hash,p,true,!inward);
   await requireEntryRootPermission(s.db,u,a.team,inward?'create':'read');
 };
 async function personalPage(folder:string,cursor?:string){
   await verify();
   const page=p.provider==='mybox'?await box.browse(u,{...p,folder,cursor},!hash):
     await (await services.get(s)!(u,p,folder)).list(folder,cursor);
   return page as {entries:Entry[];cursor?:string};
 }
 async function personalList(id:string){
   const result:Entry[]=[];let cursor:string|undefined;
   for(let i=0;i<10;i++){
     const page=await personalPage(id,cursor);result.push(...page.entries);
     if(!page.cursor)return result;
     cursor=page.cursor;
   }
   throw new HttpError(413,'폴더에 항목이 너무 많습니다.');
 }
 const plan:{entry:Entry;parent:string;path:string}[]=[];
 const seen=new Set<string>();
 async function scan(folder:string,path:string,depth:number){
   await verify();
   if(depth>6)throw new HttpError(413,'하위 폴더는 6단계까지 지원합니다.');
   const rows:Entry[]=inward?await personalList(folder):
     (hash?await listAiFolder(s.db,u.space_id,folder,2001,0):await listFolder(s.db,u.space_id,folder,2001)).entries;
   const selected=depth?rows:rows.filter(i=>a.items.includes(i.id));
   if(!depth&&selected.length!==a.items.length)stale();
   for(const entry of selected){
     if(seen.has(entry.id))stale();
     seen.add(entry.id);
     if(seen.size>20)throw new HttpError(413,'폴더 포함 한 번에 20개까지 가능합니다.');
     if(!entry.folder)size(entry.size);
     const full=path+nameOf(entry.name);
     plan.push({entry,parent:folder,path:full});
     if(entry.folder)await scan(entry.id,full+'/',depth+1);
   }
 }
 const first=inward?a.personal:a.team;
 await scan(first,'',0);
 const dest=new Map([[first,inward?a.team:a.personal]]);
 const completed:string[]=[];
 for(const {entry,parent,path} of plan){
   try{
     await verify();
     const to=dest.get(parent)!;
     if(!entry.folder){
       const result=await copyFile(s,u,{...p,direction:a.direction,team:inward?to:entry.id,personal:inward?entry.id:to,name:entry.name},hash);
       if(!result.copied)throw new HttpError(409,'같은 이름의 파일이 이미 있습니다.');
     }else if(inward){
       const folder=hash?await createMcpFolder(s,hash,to,entry.name):await createEntry(s,u,to,nameOf(entry.name),null);
       dest.set(entry.id,folder.id);
     }else if(p.provider==='mybox'){
       if((await personalList(to)).some(f=>f.name===entry.name))stale();
       await box.create(u,p.drive,p.root,to,entry.name,undefined,hash?verify:undefined);
       const next=(await personalList(to)).filter(i=>i.folder&&i.name===entry.name);
       if(next.length!==1)stale();
       dest.set(entry.id,next[0].id);
     }else dest.set(entry.id,await (await services.get(s)!(u,p,to)).mkdir(entry.name,verify));
     completed.push(path);
   }catch(e){return {copied:false,completed,failed:path,reason:e instanceof HttpError?e.message:'복사 결과를 확인하세요.'}}
 }
 return {copied:true,completed};
}
