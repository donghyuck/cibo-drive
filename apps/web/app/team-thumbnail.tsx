import {Folder as FolderIcon} from 'lucide-react';
import {DocumentArt} from './document-art';
import type {Folder} from './file-browser';

export function TeamThumbnail({item,tile=false}:{item:Folder['entries'][number];tile?:boolean}){
  return <span className={'td-art '+(tile?'td-art-tile':'td-art-row')} aria-hidden="true">
    {item.folder?<FolderIcon className="td-folder-art"/>:
      <DocumentArt name={item.name} src={item.thumbnail?.image ? '/api/files/'+encodeURIComponent(item.id)+'/thumbnail' : undefined}/>}
  </span>;
}
