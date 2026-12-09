import {DocumentNotes} from './document-notes';
import {X} from 'lucide-react';
import type {Folder as DriveFolder} from './file-browser';
import {TeamThumbnail} from './team-thumbnail';
import {FileInformation} from './file-information';
import {DocumentCatalog} from './catalog-fields';
import {fileSize, fileType} from './file-table';
import {useDriveLocale} from './drive-language';

type Item = DriveFolder['entries'][number];
export function TeamDocumentDetails({selected,location,close,accountId,writable,admin,panelId='team-document-details'}:{
  accountId:string;writable:boolean;admin:boolean;
  selected:Item[];location:string;close:()=>void;panelId?:string;
}){
  const {label}=useDriveLocale();
  const focus=selected.length===1?selected[0]:undefined;
  const count=(item:Item)=>item.folder ? item.file_count==null?'—':label(item.file_count+'개 파일',item.file_count+' files') : fileSize(item.size);
  const date=(item:Item)=>item.registered_at?new Date(item.registered_at).toLocaleDateString('ko-KR'):'—';
  return <aside id={panelId} className="td-inspector" aria-label={label('선택 세부 정보','Selection details')}>
      <button type="button" className="td-inspector-close" aria-label={label('세부 정보 닫기','Close details')} onClick={close}><X size={16}/></button>
      {focus && <><h2 className="td-inspector-name">{focus.name}</h2><div className="td-inspector-art" data-folder={focus.folder || undefined}><TeamThumbnail key={focus.id} item={focus} tile/></div></>}
      {selected.length>1 && <p className="td-inspector-status">{label(selected.length+'개 항목 선택됨',selected.length+' items selected')}</p>}
      {focus?<>{focus.folder?<dl><dt>{label('위치','Location')}</dt><dd>{focus.location?.join(" / ") || location}</dd><dt>{label('유형','Type')}</dt><dd>{fileType(focus)}</dd><dt>{label('등록일','Date added')}</dt><dd>{date(focus)}</dd><dt>{label('크기','Size')}</dt><dd>{count(focus)}</dd></dl>:<div key={focus.id}><FileInformation file={focus}/><DocumentCatalog fileId={focus.id} canClassify={false} compact/><DocumentNotes fileId={focus.id} accountId={accountId} writable={writable} admin={admin}/></div>}</>:
      !selected.length && <p className="td-inspector-status">{label('목록에서 항목을 선택하세요.','Select an item in the list.')}</p>}</aside>;
}
