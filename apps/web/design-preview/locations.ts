import { saved, save } from '../src/shared/preferences';
export { designPreview, saved, save, sourceUrl } from '../src/shared/preferences';
import { makeLocation, type Location } from '../src/shared/location';
export { makeLocation, type Location } from '../src/shared/location';
import docs from './documents.json';

const initial = [
  makeLocation('preview-root','팀 문서','oci',false,true),
  makeLocation('archive','프로젝트 아카이브','naver',false,true),
  makeLocation('personal-ms','내 OneDrive','OneDrive',true,false),
];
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

export function personalRecentIds(rootId:string):string[] {
  return saved('personal-recent.'+rootId,[]);
}
export function recordPersonalOpen(rootId:string,id:string) {
  save('personal-recent.'+rootId,[id,...personalRecentIds(rootId).filter(value=>value!==id)].slice(0,30));
}
