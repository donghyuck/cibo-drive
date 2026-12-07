import type { StorageRoot } from '../app/storage-settings';
import docs from './documents.json';

export const designPreview = process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true';
export type Location = StorageRoot & {personal:boolean; agent:boolean};
export function makeLocation(id:string, name:string, provider:string, personal:boolean, agent:boolean):Location {
  return {id,name,folderName:name,provider,personal,agent,storageId:0};
}
const initial = [
  makeLocation('preview-root','팀 문서','oci',false,true),
  makeLocation('archive','프로젝트 아카이브','naver',false,true),
  makeLocation('personal-ms','내 OneDrive','OneDrive',true,false),
];
export function saved<T>(key:string, fallback:T):T {
  try { return JSON.parse(localStorage.getItem('cibo.ux.'+key) || 'null') ?? fallback; }
  catch { return fallback; }
}
export function save(key:string,value:unknown) { localStorage.setItem('cibo.ux.'+key,JSON.stringify(value)); }
export function locations():Location[] {return saved('locations',initial).filter(root=>!root.personal || root.provider==='OneDrive').map(root=>{
  const sample = initial.find(item=>item.id===root.id);
  return sample && root.provider==='object' ? {...root,provider:sample.provider} : root;
});}
export const originFor = (doc:typeof docs[number]) => doc.rootId || 'preview-root';
export const parentFor=(doc:typeof docs[number])=>doc.folder?originFor(doc)+'/'+doc.folder:originFor(doc);
export const pathFor=(doc:typeof docs[number])=>[locations().find(r=>r.id===originFor(doc))?.name || '',...(doc.folder?[doc.folder]:[])];
export const folders=docs.flatMap(d=>d.folder?[{id:parentFor(d),name:d.folder,parent_id:originFor(d)}]:[]);
export function recentIds():string[] {return saved('recent',docs.slice(-3).map(d=>d.id));}
export function markRecent(id:string) {if(docs.some(d=>d.id===id)) save('recent',[id,...recentIds().filter(v=>v!==id)].slice(0,18));}
export function sourceUrl(id:string) {return '/?read=1&file='+encodeURIComponent(id);}

export function personalRecentIds(rootId:string):string[] {
  return saved('personal-recent.'+rootId,[]);
}
export function recordPersonalOpen(rootId:string,id:string) {
  save('personal-recent.'+rootId,[id,...personalRecentIds(rootId).filter(value=>value!==id)].slice(0,30));
}
