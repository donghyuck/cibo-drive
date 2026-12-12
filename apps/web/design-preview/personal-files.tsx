import {FileLayoutSwitch, CloseButton} from '../app/workspace-buttons';
import {UploadProgressButton,type UploadState} from '../app/upload-progress-button';
import {useRef,useState,type ReactNode} from 'react';
import {ChevronRight,ExternalLink,FileText,Folder as FolderIcon,Search} from 'lucide-react';
import {ContentSkeleton} from '../app/content-skeleton';
import {api} from '../app/drive-api';
import type {Folder} from '../app/file-browser';
import {FileDropNotice,useFileDrop} from './file-drop';
import {WorkspacePage} from './workspace-page';
import docs from './documents.json';
import {folders,markRecent,originFor,pathFor,personalRecentIds,recordPersonalOpen,saved,save,sourceUrl} from './locations';

type Entry=Folder['entries'][number];

export function PersonalFiles({initial,rootId,rootName,onFolder,writable,connectionTrigger}:{
  initial:Folder; rootId:string;rootName:string;onFolder:(id:string)=>void;writable:boolean;connectionTrigger?:ReactNode;
}) {
  const [view,setView]=useState(initial);
  const [tab,setTab]=useState<'files'|'recent'>('files');
  const [layout,setLayout]=useState<'list'|'grid'>(()=>saved('personal-file-layout','list'));
  function chooseLayout(next:'list'|'grid') {
    setLayout(next);
    save('personal-file-layout',next);
  }
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState<Entry>();
  const [recent,setRecent]=useState(()=>personalRecentIds(rootId));
  const [uploadState,setUploadState]=useState<UploadState>('idle');
  const busy=uploadState==='pending';
  const [error,setError]=useState('');
  const uploadLock=useRef(false);
  const picker=useRef<HTMLInputElement>(null);
  const lastRow=useRef<HTMLButtonElement>(null);
  const current=view.current;
  const shown=(tab==='files'?view.entries:recent.flatMap(id=>{
    const doc=docs.find(d=>d.id===id&&originFor(d)===rootId);
    return doc?[{id:doc.id,name:doc.title+'.md',folder:false,size:null,registered_at:null,location:pathFor(doc),thumbnail:{image:false,excerpt:doc.text,pending:false}}]:[];
  })).filter(entry=>entry.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const document=docs.find(doc=>doc.id===selected?.id);
  function close() {setSelected(undefined);lastRow.current?.focus();}
  async function upload(files:File[]) {
    if(!writable || tab!=='files' || uploadLock.current) return;
    uploadLock.current=true;
    setUploadState('pending');setError('');
    let failure='';
    try {
      for(const file of files){
        if(file.size>64*1024*1024) throw new Error('파일당 최대 64 MiB까지 올릴 수 있습니다.');
        await api('files?parent='+encodeURIComponent(current.id),{method:'POST',body:file});
      }
    }catch(err){failure=String(err);}
    try{setView(await api('folder?id='+encodeURIComponent(current.id)));}
    catch(err){failure ||= String(err);}
    setError(failure);
    setUploadState(failure?'failed':'done');
    uploadLock.current=false;
  }

  const fileDrop=useFileDrop(writable && tab==='files' && !busy, files=>void upload(files));
  return <WorkspacePage dragHandlers={fileDrop.handlers} title={rootName} scene="personal" action={connectionTrigger}
    breadcrumb={tab==='files' && <nav className="personal-path" aria-label="원본 폴더 경로">
        {current.parent_id ? <>
          <button type="button" onClick={()=>onFolder(rootId)}>{rootName}</button>
          <ChevronRight size={14} aria-hidden="true"/>
          <span aria-current="location">{folders.find(folder=>folder.id===current.id)?.name ?? current.name}</span>
        </> : <span aria-current="location">내 파일</span>}
      </nav>}
    >
      <div className="personal-file-tools workspace-action-bar">
        <div className="plugin-switch segmented-control" role="group" aria-label="파일 보기">
          <button aria-pressed={tab==='files'} onClick={()=>{setTab('files');setSelected(undefined);}}>내 파일</button>
          <button aria-pressed={tab==='recent'} onClick={()=>{setTab('recent');setSelected(undefined);}}>최근 열어본 파일</button>
        </div>
        <label className="icon-search-field"><Search size={17} aria-hidden/><input type="search" aria-label="파일 이름 검색" placeholder="파일 이름 검색" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <FileLayoutSwitch className="personal-layout-switch" layout={layout} onChange={chooseLayout} />
        {writable && tab==='files'&&<UploadProgressButton state={uploadState} onClick={()=>picker.current?.click()}/>}
      </div>
      <input ref={picker} hidden multiple type="file" onChange={e=>{const files=Array.from(e.target.files??[]);e.target.value='';if(files.length)void upload(files);}}/>
      {fileDrop.active && <FileDropNotice>이 폴더에 파일 놓기</FileDropNotice>}
      {error&&<p role="alert">{error}</p>}
      <div className="personal-split" data-preview={Boolean(selected)}>
        <div className="personal-file-list" data-layout={layout} aria-busy={busy}>
          {busy && <ContentSkeleton layout={layout} label="파일을 올리고 목록을 갱신하는 중…"/>}
          {!busy && <>
          {layout==='list'&&<div className="personal-list-head"><span>이름</span><span>{tab==='recent'?'위치':'종류'}</span></div>}
          {shown.map(entry=><button type="button" className="personal-file-row" key={entry.id} data-folder={entry.folder} title={entry.name}
            aria-pressed={entry.folder?undefined:selected?.id===entry.id}
            onClick={e=>{
              if(entry.folder){onFolder(entry.id);return;}
              lastRow.current=e.currentTarget;
              setSelected(entry);
              if(docs.some(d=>d.id===entry.id)){markRecent(entry.id);recordPersonalOpen(rootId,entry.id);setRecent(personalRecentIds(rootId));}
            }}>
            {layout==='grid' && !entry.folder && <span className="personal-card-art" aria-hidden="true">
              {entry.thumbnail?.excerpt ?
                <span className="personal-card-sheet">{entry.thumbnail.excerpt}</span> : <FileText size={38}/>}
            </span>}
            <span className="personal-card-title">{entry.folder ? <FolderIcon size={20}/> : layout==='list' && <FileText size={20}/>}<strong>{entry.name}</strong>{layout==='grid' && entry.folder && <ChevronRight className="personal-folder-arrow" size={15} aria-hidden="true"/>}</span>
            <small>{tab==='recent'?entry.location?.slice(1).join(' / ')||rootName:entry.folder?'폴더':entry.name.split('.').at(-1)?.toUpperCase()}</small>
          </button>)}
          {!shown.length&&<p>{query?'일치하는 파일이 없습니다.':tab==='recent'?'최근 열어본 파일이 없습니다.':'이 폴더가 비어 있습니다.'}</p>}
          </>}
        </div>
        {selected&&<aside className="personal-file-preview" aria-label="파일 미리보기" onKeyDown={e=>{if(e.key==='Escape')close();}}>
          <header><strong>미리보기</strong><CloseButton label="미리보기 닫기" onClick={close}/></header>
          <div><h2>{selected.name}</h2><p>{selected.location?.join(' / ')||rootName}</p>
            {document?<><div className="personal-preview-document">{document.text}</div><a href={sourceUrl(selected.id)} target="_blank" rel="noopener">원문 열기 <ExternalLink size={14}/></a></>:<p>이 파일의 미리보기는 제공되지 않습니다.</p>}
          </div>
        </aside>}
      </div>
  </WorkspacePage>;
}
