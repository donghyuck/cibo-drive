import type { StorageRoot } from './types/drive';
export type Location = StorageRoot & {personal:boolean; agent:boolean};
export function makeLocation(id:string, name:string, provider:string, personal:boolean, agent:boolean):Location {
  return {id,name,folderName:name,provider,personal,agent,storageId:0};
}
