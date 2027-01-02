import {useListLayout} from './list-controls';
import {FileLayoutSwitch} from '../../shared/ui/workspace-buttons';
import {usePage} from './list-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {useEffect,useRef,useState} from 'react';
import {api} from '../../shared/api/drive-api';
import {fileSize} from '../team-drive/file-table';
import {DocumentArt} from '../reader/document-art';
import type {AvailableRecentFile,RecentDocument,RecentFileState} from './recent-documents';
import { sourceUrl } from '../../shared/preferences';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const recentFilesUrl=(ids:string)=>'recent-files?'+new URLSearchParams({ids});

function RecentRow({item,grid,preview,state,checked,onOpen,onSampleOpen,opening}:{
  item:RecentDocument;grid:boolean;preview:boolean;state?:RecentFileState;checked:boolean;
  onOpen:(id:string, trigger:HTMLButtonElement|null)=>void;onSampleOpen?:(id:string)=>void;opening:boolean;
}){
  const {language,text:localize}=useUiLocale();
  const button=useRef<HTMLButtonElement>(null);
  const info=state?.status==='available'?state:undefined;
  const status=preview || info ? undefined : state?.status==='deleted' ? '삭제됨' : checked ? '접근할 수 없는 문서' : '파일 상태 확인 중…';
  const name=info?.name ?? item.name;
  const date=info?.registered_at ?? item.registered_at;
  const path=(info?.location ?? item.path).join(' / ');
  const format=name.includes('.')?name.split('.').pop()?.toUpperCase():'—';
  const body=<>
    <span className={grid?'file-icon':'file-table-thumb'} aria-hidden="true">
      <DocumentArt name={name} className={grid?'art-thumbnail':undefined}
        src={info?.hasThumbnail ? '/api/files/'+encodeURIComponent(item.id)+'/thumbnail' : undefined}/>
    </span>
    <span className={grid?'filename':'file-table-label'}>
      <span className="file-table-title" title={name}>{name}</span>
      <small className={state?.status==='deleted'?'recent-deleted':undefined}>{status?localize(status):path}</small>
    </span>
  </>;
  const content=grid?body:<span className="file-table-name">{body}</span>;
  const registered=date ? <time dateTime={date}>{new Date(date).toLocaleDateString(language)}</time>:'—';
  const size=fileSize(info?.size ?? item.size ?? null);
  const action=info && !opening ? ()=>onOpen(item.id,button.current) : undefined;
  const entry=preview
    ? <a href={sourceUrl(item.id)} target="_blank" rel="noopener" onClick={()=>onSampleOpen?.(item.id)}>{content}</a>
    : info ? <button type="button" ref={button} className="recent-document-open" disabled={opening} onClick={event=>{
        event.stopPropagation();
        action?.();
      }}>{content}</button> : grid ? <div>{content}</div> : content;
  if(grid)return <li className="file-grid-card">
    {entry}
    <footer className="file-grid-footer"><span>{registered}</span><span>{size}</span><span>{format}</span></footer>
  </li>;
  return <tr data-recent-open={action ? true : undefined} onClick={action}>
    <td className="file-table-entry">{entry}</td>
    <td>{registered}</td><td>{size}</td><td>{format}</td>
  </tr>;
}

export function RecentDocumentTable({items,preview=false,onSampleOpen,onOpen}:{items:RecentDocument[];preview?:boolean;
  onSampleOpen?:(id:string)=>void;onOpen?:(file:AvailableRecentFile, trigger:HTMLButtonElement|null)=>void;
}){
  const {t:localizedUi}=useUiLocale();

  const ids=[...new Set(items.map(item=>item.id).filter(id=>uuid.test(id)))].sort().join(',');
  const [verified,setVerified]=useState<{ids:string;files:RecentFileState[]}>();
  const [opening,setOpening]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>{
    if(preview || !ids)return;
    const controller=new AbortController();
    api(recentFilesUrl(ids),{signal:controller.signal}).then((files:RecentFileState[])=>{
      if(!controller.signal.aborted)setVerified({ids,files});
    }).catch(()=>{if(!controller.signal.aborted)setVerified({ids,files:[]});});
    return ()=>{
      controller.abort();
      pending.current?.abort();
    };
  },[ids,preview]);

  const checked=verified?.ids===ids;
  const files=checked?verified.files:[];
  async function open(id:string, trigger:HTMLButtonElement|null) {
    if(pending.current || !onOpen)return;
    const controller=new AbortController();
    pending.current=controller;
    setOpening(true);
    try{
      const [file]=await api(recentFilesUrl(id),{signal:controller.signal}) as RecentFileState[];
      if(controller.signal.aborted)return;
      setVerified(previous=>({ids,files:[...(previous?.files??[]).filter(item=>item.id!==id),file??{id,status:'unavailable'}]}));
      if(file?.status==='available')onOpen(file,trigger);
    }catch{
      if(!controller.signal.aborted)setVerified(previous=>({ids,files:[
        ...(previous?.files??[]).filter(item=>item.id!==id),{id,status:'unavailable'},
      ]}));
    }finally{
      if(pending.current===controller){
        pending.current=null;
        setOpening(false);
      }
    }
  }

  const listing=usePage(items,ids);
  const view=useListLayout('cibo.recent.layout');
  if(!items.length)return <p className="empty-state"><LocalizedUiText id="ui.no-recently-opened-documents"/></p>;
  const grid=view.layout==='grid';
  const entries=listing.items.map(item=><RecentRow key={item.id} grid={grid} item={item} preview={preview}
        state={files.find(file=>file.id===item.id)} checked={checked||!uuid.test(item.id)}
        onOpen={open} onSampleOpen={onSampleOpen} opening={opening}/>);
  return <div className="workspace recent-document-list" data-team-documents="true">
    <FileLayoutSwitch {...view}/>
    {grid ? <ul className="items grid" data-collection="grid" aria-label={localizedUi("ui.recent-documents")}>{entries}</ul>
    : <div className="file-table-scroll" data-collection={view.layout}><table className="file-table" aria-label={localizedUi("ui.recent-documents")}>
      <colgroup><col/><col className="recent-date"/><col className="recent-size"/><col className="recent-format"/></colgroup>
      <thead><tr>{[localizedUi("ui.name"),localizedUi("ui.added"),localizedUi("ui.size"),localizedUi("ui.format")].map(title=><th key={title} scope="col">{title}</th>)}</tr></thead>
      <tbody>{entries}</tbody>
    </table></div>}{listing.controls}
  </div>;
}
