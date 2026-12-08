import {Folder as FolderIcon} from 'lucide-react';
import {LoadingImage} from './loading-image';
import {fileType} from './file-table';
import type {Folder} from './file-browser';

export function TeamThumbnail({item,tile=false}:{item:Folder['entries'][number];tile?:boolean}){
  return <span className={'td-art '+(tile?'td-art-tile':'td-art-row')} aria-hidden="true">
    {item.folder?<FolderIcon className="td-folder-art"/>:item.thumbnail?.image?<LoadingImage alt="" src={'/api/files/'+encodeURIComponent(item.id)+'/thumbnail'} loading="lazy" decoding="async"/>:item.thumbnail?.excerpt?<span className="excerpt-thumb">{item.thumbnail.excerpt}</span>:<span className="td-file-format">{fileType(item)}</span>}
  </span>;
}
