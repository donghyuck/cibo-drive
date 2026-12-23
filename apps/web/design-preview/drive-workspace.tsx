import {HomeServices} from '../app/home-services';
import {IconButton, Dropdown} from '../app/ui-controls';
import {FileLayoutSwitch} from '../app/workspace-buttons';
import {DriveTooltips} from '../app/drive-tooltips';
import {ContentSkeleton} from '../app/content-skeleton';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../app/drive-language';
import { SettingSwitch } from '../app/setting-switch';
import {OperationNoticeContext} from '../app/operation-toast';
import {runUploadDemo,waitForPreview} from './upload-demo';
import {UploadProgressButton} from '../app/upload-progress-button';
import {useContext,useEffect,useRef,useState} from 'react';
import {api,filePreviewUrl,uploadFile} from '../app/drive-api';
import {uploadBatch,type UploadIssue,type UploadStep} from '../app/upload-batch';
import {UploadFeedback} from '../app/upload-feedback';
import {RecentDocumentTable} from '../app/recent-document-table';
import {recentDocuments,type AvailableRecentFile} from '../app/recent-documents';
import {Database,Cloud,FileText,Pin,ChevronRight,Check,Copy,Search} from 'lucide-react';
import {FileDropNotice,useFileDrop} from './file-drop';
import {WorkspacePage} from './workspace-page';
import {StorageProviderIcon,storageProvider} from '../app/storage-provider';
import {StorageUsage,formatStorageBytes} from '../app/storage-usage';
import {sampleStorageCapacity} from './storage-capacity';
import type {FolderPath} from '../app/file-browser';
import type {StorageRoot} from '../app/storage-settings';
import docs from './documents.json';
import {designPreview,locations,makeLocation,markRecent,originFor,pathFor,recentIds,save,saved,sourceUrl} from './locations';

export type PersonalHomeRoot = {provider?:'google'|'onedrive'|'mybox';id:string; connectionId:string; folderId:string; name:string};
type HomeHit = FolderPath & {id:string; name:string; folder?:boolean; href?:string};

export function DriveHome({team,openPlugins,openAgent,roots,onRoot,manageTeam,connectPersonal,writable,personalRoots=[],recentScope,onOpenRecent,guide}:{
  team?:boolean;openPlugins?:React.ComponentProps<typeof HomeServices>['openPlugins'];openAgent?:()=>void;
  writable:boolean;manageTeam?:()=>void;connectPersonal:()=>void;roots:StorageRoot[];
  onRoot:(id:string, path?:FolderPath)=>void;personalRoots?:PersonalHomeRoot[];recentScope?:string;
  guide?:React.ReactNode;
  onOpenRecent?:(file:AvailableRecentFile, trigger:HTMLButtonElement|null)=>void;
}) {
  const {t:localizedUi,text:localize,label:translate}=useUiLocale();

  const dialog=useRef<HTMLDialogElement>(null);
  const [destination,setDestination]=useState('');
  const [queuedFiles,setQueuedFiles]=useState<File[]>([]);
  const [step,setStep]=useState<UploadStep>();
  const [issues,setIssues]=useState<UploadIssue[]>([]);
  const [uploading,setUploading]=useState(false);
  const [slowDemo,setSlowDemo]=useState(false);
  const [uploadProgress,setUploadProgress]=useState<number>();
  const notify=useContext(OperationNoticeContext);
  const uploadLock=useRef(false);
  const picker=useRef<HTMLInputElement>(null);
  const [error,setError]=useState('');
  const [layout,setLayout]=useState<'list'|'grid'>('list');
  const [sort,setSort]=useState('favorite');
  const [pins,setPins]=useState(()=>saved<string[]>('pins',['preview-root','personal-ms']));
  const [query,setQuery]=useState('');
  const [recent,setRecent]=useState(recentIds);
  const term=query.trim().toLocaleLowerCase();
  const connected = designPreview ? locations().filter(location => roots.some(root => root.id === location.id)) : [
    ...roots.map(root=>({...root,personal:false,agent:false})),
    ...personalRoots.map(root=>makeLocation(root.id,root.name,root.provider==='mybox'?'MYBOX':root.provider==='google'?'Google Drive':'OneDrive',true,false)),
  ];
  const [liveHits,setLiveHits]=useState<HomeHit[]>([]);
  const [searchError,setSearchError]=useState('');
  const [searching,setSearching]=useState(false);
  useEffect(()=>{
    if (designPreview || !term) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setSearching(true);
    setSearchError('');
    setLiveHits([]);
    const timer = setTimeout(async ()=>{
      try {
        const q = new URLSearchParams({q:term.slice(0,200),cards:'1',folders:'1'});
        async function collect(source: string, search: Promise<HomeHit[]>) {
          try {
            const hits = await search;
            if (!signal.aborted) setLiveHits(previous => [...previous, ...hits]);
          } catch (error) {
            if (!signal.aborted) setSearchError(previous =>
              [previous, source + ' · ' + (error as Error).message].filter(Boolean).join(' / '));
          }
        }
        await Promise.all([
          roots.length ? collect('팀 드라이브', api('search?' + q,{signal})) : undefined,
          personalRoots.some(root=>(root.provider??'onedrive')==='onedrive') ? collect('OneDrive', api('personal-drives/search?' + new URLSearchParams({q:term.slice(0,200)}),{signal})
            .then((response:{results:HomeHit[]; failures:{source:string;reason:string}[]}) => {
              if (!signal.aborted && response.failures.length)
                setSearchError(previous => [previous,...response.failures.map(failure=>failure.source + ' · ' + failure.reason)].filter(Boolean).join(' / '));
              return response.results.filter(hit=>hit.href?.startsWith('/api/personal-drives/'));
            })) : undefined,
        ]);
      } catch (error) {
        if(!signal.aborted) setSearchError((error as Error).message);
      } finally {
        if(!signal.aborted) setSearching(false);
      }
    },250);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[term,roots.length,personalRoots.length,personalRoots.some(root=>(root.provider??'onedrive')==='onedrive')]);
  const [liveRecent]=useState(()=>recentScope ? recentDocuments(recentScope) : []);

  const showTeamDrives = roots.length > 0 || Boolean(manageTeam);
  const groups = [
    { title: '팀 드라이브', personal: false, rows: connected.filter(row => !row.personal), action: manageTeam, actionLabel: '팀 저장소 추가' },
    { title: '개인 드라이브', personal: true, rows: connected.filter(row => row.personal), action: connectPersonal, actionLabel: '개인 저장소 연결' },
  ].filter(group=>group.personal||showTeamDrives);
  const availableDocs=docs.filter(doc=>connected.some(root=>root.id===originFor(doc)));
  const visible=term ? availableDocs.filter(d=>(d.title+'.md '+pathFor(d).join(' / ')).toLocaleLowerCase().includes(term)) :
    recent.flatMap(id=>availableDocs.filter(d=>d.id===id));
  const uploads=term?saved<{id:string;parent_id:string;name:string;location:string[]}[]>('uploads',[])
    .filter(f=>(f.name+' '+f.location.join(' / ')).toLocaleLowerCase().includes(term)):[];
  const toggle=(id:string)=>{const next=pins.includes(id)?pins.filter(v=>v!==id):[...pins,id];save('pins',next);setPins(next);};
  function chooseUpload(files:File[] = []) {
    setError('');setQueuedFiles(files);
    if(dialog.current?.open) return;
    setDestination('');dialog.current?.showModal();
  }
  const acceptsUpload=(row:{personal:boolean;provider:string|null})=>row.personal?row.provider!=='Google Drive':writable;
  const canUpload=connected.some(acceptsUpload);
  const fileDrop=useFileDrop(canUpload && !uploading, chooseUpload);
  async function upload(files:File[]) {
    const target = connected.find(row=>row.id===destination && acceptsUpload(row));
    if(!target || !files.length || uploadLock.current) return;
    setQueuedFiles(files);
    uploadLock.current=true;
    setUploading(true);setIssues([]);setStep(undefined);setError('');setUploadProgress(undefined);
    try {
      const personal = personalRoots.find(row=>row.id===destination);
      const limit = designPreview ? 64 : personal ? 16 : (await api('upload-policy')).limitMiB;
      if(designPreview && slowDemo) await runUploadDemo(setUploadProgress);
      let searchDelayed = false;
      const failed = await uploadBatch(files,setStep,async file => {
        if (!designPreview) setUploadProgress(undefined);
        if(file.size>limit*1024*1024) throw new Error(translate(`파일당 최대 약 ${formatStorageBytes(limit*1024**2,2)}까지 올릴 수 있습니다.`,`Files can be up to approx. ${formatStorageBytes(limit*1024**2,2)}.`));
        const query = personal ? new URLSearchParams({name:file.name,folder:personal.folderId,root:personal.folderId})
          : new URLSearchParams({parent:destination,name:file.name});
        const path = personal ? 'personal-drives/' + (personal.provider==='mybox'?'mybox/':'') + personal.connectionId + '/upload?' + query : 'files?' + query;
        if(designPreview) await api(path,{method:'POST',body:file});
        else {
          const uploaded = await uploadFile(path,file,setUploadProgress);
          if (uploaded?.immediatelySearchable === false) searchDelayed = true;
        }
      });
      setQueuedFiles(failed.map(issue=>issue.file));
      if (failed.length) {
        setIssues(failed);
        setError(failed[0].message);
        if(failed.length < files.length) notify({message:(files.length-failed.length)+'개 파일을 업로드했습니다.'});
        return;
      }
      if(designPreview && slowDemo) {
        setUploadProgress(100);
        await waitForPreview(650);
      }
      dialog.current?.close();
      notify({message: files.length+'개 파일을 업로드했습니다.' + (searchDelayed ? ' 검색 반영이 지연될 수 있습니다.' : '')});
      onRoot(destination);
    } catch(error) {
      setError((error as Error).message);
    } finally {
      uploadLock.current=false;setUploading(false);setUploadProgress(undefined);
    }
  }
  const services = !designPreview && openPlugins && openAgent &&
    <HomeServices team={!!team} empty={!personalRoots.length} openAgent={openAgent} openPlugins={openPlugins}/>;
  return <WorkspacePage dragHandlers={fileDrop.handlers} title={localizedUi("ui.drive")} scene="driveHome">
    <DriveTooltips team={false} home/>
    <div className="ux-findbar workspace-action-bar"><label className="icon-search-field"><Search size={17} aria-hidden/><input type="search" aria-label={localizedUi("ui.search-file-or-folder-name")} placeholder={localizedUi("ui.find-by-filename-or-folder")} value={query} onChange={e=>setQuery(e.target.value)}/></label>{canUpload && <UploadProgressButton state={uploading ? 'pending' : 'idle'} onClick={()=>chooseUpload()}/>}</div>
      {fileDrop.active && <FileDropNotice><LocalizedUiText id="ui.drop-files-to-select-an-upload"/></FileDropNotice>}
      {!term && guide}
      {!term && !team && services}
      {!term && <section className="drive-overview" data-personal-only={!showTeamDrives||undefined} aria-labelledby="drive-overview-title">
        <header><h2 id="drive-overview-title"><LocalizedUiText id="ui.storage-overview"/></h2>{connected.length>0 && <div className="home-tools">
          <Dropdown label={translate('저장소 정렬','Sort drives')} value={sort} onChange={e=>setSort(e.target.value)}>
            <option value="favorite">{translate('즐겨찾기 우선','Favorites first')}</option>
            <option value="name">{translate('이름순','Name')}</option>
          </Dropdown>
          <FileLayoutSwitch className="home-layout" layout={layout} onChange={setLayout}/>
        </div>}</header>
        {designPreview && <dl className="drive-overview-summary">
          {showTeamDrives&&<div><dt><Database size={16}/><LocalizedUiText id="ui.team-drives"/></dt><dd>{connected.filter(row=>!row.personal).length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></dd></div>}
          <div><dt><Cloud size={16}/><LocalizedUiText id="ui.personal-drives" englishLeadingSpace/></dt><dd>{connected.filter(row=>row.personal).length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></dd></div>
          {designPreview && <div><dt><Search size={16}/><LocalizedUiText id="ui.agent-read-access"/></dt><dd>{connected.filter(row=>row.agent).length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></dd></div>}
        </dl>}
        <div className={layout==='grid'?'drive-overview-groups home-grid':'drive-overview-groups'}>{groups.map(group=><section key={group.title} aria-label={localize(group.title)}>
          <header><h3>{localize(group.title)}</h3>{group.action && <button type="button" onClick={group.action}>{localize(group.actionLabel)}</button>}</header>
          {group.rows.length ? <ul className="drive-overview-list">{[...group.rows].sort((a,b)=>sort==='name'?a.name.localeCompare(b.name):Number(pins.includes(b.id))-Number(pins.includes(a.id))).map(row=><li key={row.id}>
            <StorageProviderIcon provider={row.provider}/>
            <div className="drive-overview-identity">
              <button type="button" className="drive-overview-open" onClick={()=>onRoot(row.id)}>{row.name}<ChevronRight size={16}/></button>
              <small>{group.personal ? row.provider==='MYBOX'?'NAVER MYBOX':row.provider==='Google Drive'?'Google Drive':'Microsoft OneDrive' : storageProvider(row.provider).name}</small>
              {designPreview && <StorageUsage capacity={sampleStorageCapacity[row.id]} scope={group.personal ? 'Microsoft 계정 용량 · 샘플' : 'Cibo 관리 파일 · 샘플'}/>}
            </div>
            <IconButton className="drive-overview-pin" aria-pressed={pins.includes(row.id)} label={row.name+' '+localizedUi("ui.favorite")} onClick={()=>{
              toggle(row.id);
              notify({message:pins.includes(row.id)?translate('즐겨찾기에서 제거했습니다.','Removed from favorites.'):translate('즐겨찾기에 추가했습니다.','Added to favorites.')});
            }}><Pin size={16}/></IconButton>
          </li>)}</ul> : <p><LocalizedUiText id="ui.no-connected-storage"/></p>}
        </section>)}</div>
      </section>}
      {!term && team && services}
      <header><h2>{term?localizedUi("ui.search-results"):localizedUi("ui.recent-documents")}</h2>{term && designPreview && <small role="status">{visible.length+uploads.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></small>}</header>
      {!term ? <RecentDocumentTable
        key={recentScope}
        items={designPreview ? visible.map(doc=>({id:doc.id,name:doc.title+'.md',path:pathFor(doc)})) : liveRecent}
        preview={designPreview} onOpen={onOpenRecent} onSampleOpen={designPreview?id=>{markRecent(id);setRecent(recentIds())}:undefined}/>
        : designPreview ? <>
      <div className="ux-recents">{visible.map(d=><a key={d.id} href={sourceUrl(d.id)} target="_blank" rel="noopener" onClick={()=>{markRecent(d.id);setRecent(recentIds());}}><FileText size={19}/><strong>{d.title}.md</strong><small>{pathFor(d).join(' / ')}</small><ChevronRight size={15}/></a>)}{uploads.map(f=><button key={f.id} onClick={()=>onRoot(f.parent_id)}><FileText size={19}/><strong>{f.name}</strong><small>{f.location.join(' / ')} <LocalizedUiText id="ui.open-folder"/></small><ChevronRight size={15}/></button>)}</div>
      {term && !visible.length && !uploads.length && <p role="status"><LocalizedUiText id="ui.no-matching-documents-try-a-different"/></p>}
      </> : <>
        {searchError && term && <p role="alert">{searchError}</p>}
        {searching && term && <ContentSkeleton layout="list" count={3} label={localizedUi("ui.searching-storage")}/>}
        <div className="ux-recents">{liveHits.map(hit=>hit.folder
          ? <button type="button" key={hit.id} onClick={()=>onRoot(hit.id,hit)}><Database size={19}/><strong>{hit.name}</strong><small>{hit.location?.join(' / ')}</small></button>
          : <a key={hit.id} href={hit.href ?? filePreviewUrl(hit.id)} target="_blank" rel="noopener"><FileText size={19}/><strong>{hit.name}</strong><small>{hit.location?.join(' / ')}</small></a>)}</div>
        {term && !searching && !searchError && !liveHits.length && <p><LocalizedUiText id="ui.no-matching-files-or-folders"/></p>}
      </>}
    <dialog className="ux-dialog" ref={dialog} aria-labelledby="home-upload-title" onCancel={event=>{if(uploadLock.current)event.preventDefault();}}><h2 id="home-upload-title"><LocalizedUiText id="ui.choose-upload-location"/></h2>
    {!!queuedFiles.length && <p>{queuedFiles.length}<LocalizedUiText id="ui.files" englishLeadingSpace/> {queuedFiles[0].name}{queuedFiles.length>1 ? localizedUi("ui.and") + (queuedFiles.length-1) + localizedUi("ui.items-2") : ''}</p>}
    {groups.map(group=><section key={group.title}><h3>{localize(group.title)}</h3>{group.rows.filter(acceptsUpload).map(row=><div className="ux-row" key={row.id}>
      <button type="button" disabled={uploading || Boolean(error)} aria-pressed={destination===row.id} onClick={()=>setDestination(row.id)}>{group.personal?<Cloud/>:<Database/>}{row.name}{destination===row.id&&<Check/>}</button>
    </div>)}</section>)}
    {designPreview && <><p><LocalizedUiText id="ui.the-preview-stores-only-filenames-and"/></p>
    <SettingSwitch label={localizedUi("ui.slow-upload-demo")} description={localizedUi("ui.play-the-sample-upload-progress-slowly")}
      disabled={uploading} checked={slowDemo} onChange={event=>setSlowDemo(event.target.checked)}/></>}
    {designPreview && uploadProgress !== undefined && <div className="preview-upload-meter">
      <p role="status">{uploadProgress === 100 ? localizedUi("ui.upload-complete") : localizedUi("ui.upload-in-progress")} · {uploadProgress}%</p>
      <progress aria-label={localizedUi("ui.sample-upload-progress")} value={uploadProgress} max={100}/>
    </div>}
    <input hidden type="file" multiple ref={picker} onChange={event=>{
      const files=Array.from(event.target.files ?? []);
      event.target.value='';
      void upload(files);
    }}/>
    {!designPreview && <UploadFeedback step={step} failure={error && queuedFiles[0] ? {
      issues:issues.length ? issues : queuedFiles.map(file=>({file,message:error})),target:connected.find(row=>row.id===destination)?.name ?? '',
    } : null} progress={uploadProgress} busy={uploading} retry={()=>void upload(queuedFiles)} dismiss={()=>setError('')}/>}
    {designPreview && error && <p role="alert"><UiMessage text={error}/></p>}
    <footer>
      <button type="button" disabled={uploading} onClick={()=>dialog.current?.close()}><LocalizedUiText id="ui.close"/></button>
      {!!queuedFiles.length && (designPreview || !error) && <button type="button" disabled={uploading || !destination} onClick={()=>void upload(queuedFiles)}>{uploading?localizedUi("ui.uploading"):localizedUi("ui.upload-files")}</button>}
      <button type="button" disabled={uploading || !destination} onClick={()=>picker.current?.click()}>{queuedFiles.length?localizedUi("ui.choose-other-files"):localizedUi("ui.choose-files")}</button>
    </footer></dialog></WorkspacePage>;
}

export function LocationSettings({personal,changed}:{personal:boolean;changed:()=>Promise<void>}) {
  const {t:localizedUi}=useUiLocale();

  const [items,setItems]=useState(locations);
  const [name,setName]=useState('');
  const [provider,setProvider]=useState('');
  const registered=items.filter(row=>row.personal===personal);
  function update(next:typeof items) {save('locations',next);setItems(next);void changed();}
  return <section className="admin ux-settings"><h2>{personal?localizedUi("ui.personal-storage"):localizedUi("ui.team-storage")}</h2>
    <section className="operation-block"><header><h3><LocalizedUiText id="ui.available-storage"/></h3></header>
      <div className="storage-catalog">{(personal ? ['OneDrive'] : ['oci','naver']).map(key=>{
        const vendor=storageProvider(key);
        return <article className="plugin-card" key={key}>
          <StorageProviderIcon provider={key}/><div><strong>{vendor.name}</strong><p>{vendor.ko}</p></div>
          <button type="button" aria-expanded={provider===key} onClick={()=>{setProvider(key);setName('');}}><LocalizedUiText id="ui.sample-connection"/></button>
        </article>;
      })}</div>
      {provider && <form onSubmit={event=>{
        event.preventDefault();
        if(!name.trim())return;
        update([...items,makeLocation(crypto.randomUUID(),name.trim(),provider,personal,!personal)]);
        setProvider('');
      }}>
        <h3>{storageProvider(provider).name} <LocalizedUiText id="ui.connect"/></h3>
        <label><LocalizedUiText id="ui.display-name"/><input autoFocus value={name} maxLength={60} onChange={event=>setName(event.target.value)} placeholder={localizedUi("ui.project-library")} required/></label>
        <div className="storage-form-actions"><button type="button" onClick={()=>setProvider('')}><LocalizedUiText id="ui.cancel"/></button><button className="primary"><LocalizedUiText id="ui.add-storage"/></button></div>
      </form>}
    </section>
    <section className="operation-block"><header><h3><LocalizedUiText id="ui.registered-storage"/></h3></header>
      {registered.length ? <ul className="operation-list">{registered.map(row=><li key={row.id} className="ux-setting-row">
        <StorageProviderIcon provider={row.provider}/><div><strong>{row.name}</strong><small>{storageProvider(row.provider).name}</small><StorageUsage capacity={sampleStorageCapacity[row.id]} scope="Cibo 관리 파일 · 샘플"/></div>
        <SettingSwitch className="storage-agent-switch" label={localizedUi("ui.agent-read-access")} description={localizedUi("ui.the-sample-agent-can-search-this")}
          checked={row.agent} onChange={event=>update(items.map(item=>item.id===row.id?{...item,agent:event.target.checked}:item))}/>
      </li>)}</ul> : <p><LocalizedUiText id="ui.no-storage-registered"/></p>}
    </section></section>;
}

export function AgentSelection({ids,question}:{ids:string[];question:string}) {
  const [excluded,setExcluded]=useState<string[]>([]);
  const notify=useContext(OperationNoticeContext);
  const dialog=useRef<HTMLDialogElement>(null);
  const records=docs.filter(d=>ids.includes(d.id));
  if(!records.length)return null;
  const allowed=(id:string)=>locations().some(r=>r.id===id&&r.agent);
  const chosen=records.filter(d=>!excluded.includes(d.id)&&allowed(originFor(d)));
  const task=[question,'아래 문서에서 근거를 찾아 원문 위치와 함께 답해줘.',...chosen.map(d=>d.title+' · '+pathFor(d).join(' / ')+' · 3줄\n'+location.origin+sourceUrl(d.id)+'&segment=0&revision=1&offset=0&length='+Array.from(d.text).length)].join('\n\n');
  async function copyTask(){
    try {await navigator.clipboard.writeText(task);notify({message:'복사했습니다. Codex에 붙여넣으세요.'});}
    catch {dialog.current?.showModal();dialog.current?.querySelector('textarea')?.select();}
  }
  return <div className="ux-agent">
    <div className="ux-copy-row"><button disabled={!chosen.length} onClick={()=>void copyTask()}><Copy size={16}/><LocalizedUiText id="ui.questions-and-sources-for-codex"/> {chosen.length}<LocalizedUiText id="ui.items-copy" englishLeadingSpace/></button>
    </div>
    <details><summary><LocalizedUiText id="ui.select-documents-to-include"/></summary>{records.map(d=><label key={d.id}>
      <input type="checkbox" disabled={!allowed(originFor(d))} checked={!excluded.includes(d.id)&&allowed(originFor(d))}
        onChange={e=>{setExcluded(e.target.checked?excluded.filter(id=>id!==d.id):[...excluded,d.id]);}}/>
      {d.title}{!allowed(originFor(d))&&<small><LocalizedUiText id="ui.agent-read-permission-required"/></small>}</label>)}</details>
    <dialog ref={dialog} className="ux-dialog"><h2><LocalizedUiText id="ui.questions-and-sources-for-codex"/></h2><p><LocalizedUiText id="ui.copy-the-selection-and-paste-it"/></p><textarea readOnly value={task}/><footer><button onClick={()=>dialog.current?.close()}><LocalizedUiText id="ui.close"/></button></footer></dialog></div>;
}

export function AgentScopePreview() {
  const {t:localizedUi}=useUiLocale();

  const [question,setQuestion]=useState('검수 기준을 비교해줘');
  const [hits,setHits]=useState<{fileId:string;name:string;text:string;path:string[]}[]|null>(null);
  const roots=locations().filter(r=>r.agent);
  return <section className="admin ux-settings"><h2><LocalizedUiText id="ui.preview-agent-search"/></h2><p><LocalizedUiText id="ui.read-access-scope"/> {roots.map(r=>r.name).join(', ') || localizedUi("ui.no-authorized-storage")}</p>
    <form onSubmit={async e=>{e.preventDefault();const {api}=await import('../app/drive-api');const data=await api('search/passages',{method:'POST',body:JSON.stringify({question,previewRoots:roots.map(r=>r.id)})});setHits(data.results);}}>
    <label><LocalizedUiText id="ui.agent-question"/><input value={question} onChange={e=>setQuestion(e.target.value)}/></label><button disabled={!question.trim()}><LocalizedUiText id="ui.test-search"/></button></form>
    {hits && <div aria-live="polite"><strong><LocalizedUiText id="ui.search-evidence"/> {hits.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></strong>{hits.map(hit=><p key={hit.fileId}><a href={sourceUrl(hit.fileId)} target="_blank" rel="noopener">{hit.path.join(' / ')} <LocalizedUiText id="ui.3-lines"/></a><br/>{hit.text}</p>)}</div>}</section>;
}
