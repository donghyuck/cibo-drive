import type { RootPermissions } from '../app/storage-settings';
import type { CatalogType } from '../app/catalog-fields';
import type { indexLabels } from '../app/index-operations';

export type FolderPath = {location?: string[]; ancestor_ids?: string[]};
export type FolderSvnSummary = {push?:{create:boolean;update:boolean;delete:boolean};canDisconnect?:boolean;repository:string;address?:string;path:string;create:boolean;update:boolean;delete:boolean};
export type Folder = FolderPath & {
  permissions?:RootPermissions;
  uploadLimitMiB: number;
  current: { id: string; name: string; parent_id: string | null; svnAncestor?:{id:string;name:string;prefix:string;svn:FolderSvnSummary}; svn?:FolderSvnSummary };
  entries: {
    labelIds?:string[];
    id: string;
    name: string;
    folder: boolean;
    file_count?: number;
    svnOnly?:string;
    svn?: FolderSvnSummary;
    document_type?:CatalogType;
    note_count?:number;
    note_match?: {id:string;title:string;snippet:string}|null;
    keywords?: string[] | null;
    project?:string|null;
    size: number | null;
    registered_at: string | null;
    location?: string[];
    ancestor_ids?: string[];
    parent_id?: string;
    knowledge_state?: keyof typeof indexLabels | null;
    thumbnail?: {
      image: boolean;
      excerpt: string | null;
      pending: boolean;
    } | null;
  }[];
};
