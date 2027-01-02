import {DriveFolderIcon} from '../workspace/drive-folder-icon';
import {DocumentArt} from '../reader/document-art';
import type {Folder} from './file-browser';

export function TeamThumbnail({item,tile=false}:{item:Folder['entries'][number];tile?:boolean}){
  return <span className={'td-art '+(tile?'td-art-tile':'td-art-row')} aria-hidden="true">
    {item.folder?<span className="td-folder-glyph" data-svn={item.svn?true:undefined}><DriveFolderIcon className="td-folder-art"/></span>:
      <DocumentArt name={item.name} src={item.thumbnail?.image ? '/api/files/'+encodeURIComponent(item.id)+'/thumbnail' : undefined}/>}
  </span>;
}
