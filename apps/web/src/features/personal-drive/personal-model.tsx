import { MyboxIcon } from './mybox';
import { type GoogleBinding } from '../svn/google-svn';
import { directoryProviders } from '../workspace/plugin-directory';
import { GoogleDriveLogo } from '../workspace/google-drive-logo';
import { OneDriveLogo } from '../../shared/ui/onedrive-logo';

export type PersonalWorkspace = 'plugins' | 'personal' | 'storage-search';
export type DriveRoot = { id: string; name: string };
export type DriveAuth = {state:'ok'|'expiring'|'reauth_required';expiresAt:string|null};
export type Connection = { writeAccess?:boolean; auth?:DriveAuth; id: string; provider: 'onedrive'|'google'|'mybox'; revision?:number; grants?:{root:string;create:boolean;readOriginal:boolean}[]; configured: boolean; rootName: string | null; roots: DriveRoot[] };
export type Catalog = { providers: { id: string; configured: boolean }[]; connections: Connection[] };
export type Entry = {
  labelIds?:string[];
  id: string; name: string; folder: boolean; size: number | null;
  canRename?:boolean; canTrash?:boolean; svnLinked?:boolean; available?:boolean; trashVersion?: string | null;
  mimeType: string | null; createdAt: string | null; modifiedAt: string | null; preview: 'docx' | 'image' | 'pdf' | 'text' | null;
};
export type FolderPage = { appFileEdit?:boolean; canAddChildren?:boolean; syncWritable?:boolean; svnBlocked?:boolean; svn?:GoogleBinding|null; current: Entry; parentId: string | null; entries: Entry[]; cursor: string | null };
export type SearchHit = { id: string; name: string; location: string[]; href: string; source: string };
export type SearchResult = {
  results: SearchHit[];
  failures: { source: string; reason: string }[];
};
export const base = 'personal-drives';
export const providerName=(id:string)=>id==='mybox'?'NAVER MYBOX':id==='google'?'Google Drive':'Microsoft OneDrive';
export const providerIcon=(id:string)=>id==='mybox'?<MyboxIcon/>:id==='google'?<GoogleDriveLogo/>:<OneDriveLogo/>;
export const connectionName=(entry:Connection)=>(entry.provider==='mybox'?'MYBOX':entry.provider==='google'?'Google Drive':'OneDrive')+(entry.rootName?' · '+entry.rootName:'');

export type Handoff={provider:typeof directoryProviders[number]['id'];action:'connect'|'manage'|'disconnect';account:string};
