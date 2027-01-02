import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../src/shared/i18n/drive-language';
import {FileLayoutSwitch, CloseButton} from '../src/shared/ui/workspace-buttons';
import {UploadProgressButton,type UploadState} from '../src/features/team-drive/upload-progress-button';
import {useRef,useState,type ReactNode} from 'react';
import {ChevronRight,ExternalLink,FileText,Folder as FolderIcon,Search} from 'lucide-react';
import {ContentSkeleton} from '../src/shared/ui/content-skeleton';
import {api} from '../src/shared/api/drive-api';
import type {Folder} from '../src/folder';
import {FileDropNotice,useFileDrop} from '../src/shared/ui/file-drop';
import {WorkspacePage} from '../src/features/workspace/workspace-page';
import docs from './documents.json';
import {folders,markRecent,originFor,pathFor,personalRecentIds,recordPersonalOpen,saved,save,sourceUrl} from './locations';

type Entry=Folder['entries'][number];

export function PersonalFiles({initial,rootId,rootName,onFolder,writable,connectionTrigger}:{
  initial:Folder; rootId:string;rootName:string;onFolder:(id:string)=>void;writable:boolean;connectionTrigger?:ReactNode;
}) {
  const {t:localizedUi}=useUiLocale();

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
    breadcrumb={tab==='files' && <nav className="personal-path" aria-label={localizedUi("ui.original-folder-path")}>
        {current.parent_id ? <>
          <button type="button" onClick={()=>onFolder(rootId)}>{rootName}</button>
          <ChevronRight size={14} aria-hidden="true"/>
          <span aria-current="location">{folders.find(folder=>folder.id===current.id)?.name ?? current.name}</span>
        </> : <span aria-current="location"><LocalizedUiText id="ui.my-files"/></span>}
      </nav>}
    >
      <div className="personal-file-tools workspace-action-bar">
        <div className="plugin-switch segmented-control" role="group" aria-label={localizedUi("ui.view-file")}>
          <button aria-pressed={tab==='files'} onClick={()=>{setTab('files');setSelected(undefined);}}><LocalizedUiText id="ui.my-files"/></button>
          <button aria-pressed={tab==='recent'} onClick={()=>{setTab('recent');setSelected(undefined);}}><LocalizedUiText id="ui.recently-opened-files"/></button>
        </div>
        <label className="icon-search-field"><Search size={17} aria-hidden/><input type="search" aria-label={localizedUi("ui.search-filenames")} placeholder={localizedUi("ui.search-filenames")} value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <FileLayoutSwitch className="personal-layout-switch" layout={layout} onChange={chooseLayout} />
        {writable && tab==='files'&&<UploadProgressButton state={uploadState} onClick={()=>picker.current?.click()}/>}
      </div>
      <input ref={picker} hidden multiple type="file" onChange={e=>{const files=Array.from(e.target.files??[]);e.target.value='';if(files.length)void upload(files);}}/>
      {fileDrop.active && <FileDropNotice><LocalizedUiText id="ui.drop-files-in-this-folder"/></FileDropNotice>}
      {error&&<p role="alert"><UiMessage text={error}/></p>}
      <div className="personal-split" data-preview={Boolean(selected)}>
        <div className="personal-file-list" data-layout={layout} aria-busy={busy}>
          {busy && <ContentSkeleton layout={layout} label={localizedUi("ui.uploading-files-and-refreshing-the-list")}/>}
          {!busy && <>
          {layout==='list'&&<div className="personal-list-head"><span><LocalizedUiText id="ui.name"/></span><span>{tab==='recent'?localizedUi("ui.location"):localizedUi("ui.kind")}</span></div>}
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
            <small>{tab==='recent'?entry.location?.slice(1).join(' / ')||rootName:entry.folder?localizedUi("ui.folder"):entry.name.split('.').at(-1)?.toUpperCase()}</small>
          </button>)}
          {!shown.length&&<p>{query?localizedUi("ui.no-matching-files"):tab==='recent'?localizedUi("ui.no-recently-opened-files"):localizedUi("ui.this-folder-is-empty-2")}</p>}
          </>}
        </div>
        {selected&&<aside className="personal-file-preview" aria-label={localizedUi("ui.file-preview")} onKeyDown={e=>{if(e.key==='Escape')close();}}>
          <header><strong><LocalizedUiText id="ui.preview"/></strong><CloseButton label={localizedUi("ui.close-preview")} onClick={close}/></header>
          <div><h2>{selected.name}</h2><p>{selected.location?.join(' / ')||rootName}</p>
            {document?<><div className="personal-preview-document">{document.text}</div><a href={sourceUrl(selected.id)} target="_blank" rel="noopener"><LocalizedUiText id="ui.open-original"/> <ExternalLink size={14}/></a></>:<p><LocalizedUiText id="ui.preview-is-unavailable-for-this-file-2"/></p>}
          </div>
        </aside>}
      </div>
  </WorkspacePage>;
}
