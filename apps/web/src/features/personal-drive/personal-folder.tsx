import { DetailNavigation,usePage } from '../workspace/list-controls';
import { Dropdown } from '../../shared/ui/ui-controls';
import { UiMessage,UiText as LocalizedUiText,useDriveLocale as useUiLocale,useDriveLocale } from '../../shared/i18n/drive-language';
import { DriveLabelScope,LabelButton,FolderLabelMenu,LabelDetails,LabelMarks,CurrentLabels } from '../team-drive/drive-labels';
import { folderCache } from './personal-folder-cache';
import { GoogleSvnBar,useGoogleSvn } from '../svn/google-svn';
import { DriveDisplay,DriveSearch,DriveTypes } from '../workspace/drive-header';
import { DriveFolderIcon } from '../workspace/drive-folder-icon';
import { TeamDrivePicker } from '../team-drive/team-drive-picker';
import { downloadZip } from '../workspace/download-zip';
import { DocumentArt } from '../reader/document-art';
import { ArrowLeft,ChevronRight,FolderPlus,Plus,Eye,Trash2 } from 'lucide-react';
import { useContext,useEffect,useMemo,useRef,useState,type FormEvent } from 'react';
import { api,apiResponse,post,uploadFile } from '../../shared/api/drive-api';
import { PersonalRowMenu } from './personal-row-menu';
import { PersonalFileChange } from './personal-file-change';
import { PersonalDocumentPreview } from './personal-document-preview';
import { FileTable,type FileSortKey,fileSize,fileType } from '../team-drive/file-table';
import { uploadBatch,type UploadStep } from '../team-drive/upload-batch';
import { UploadFeedback,type UploadFailure } from '../team-drive/upload-feedback';
import { OperationNoticeContext } from '../workspace/operation-toast';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { WorkspacePage } from '../workspace/workspace-page';
import { FolderLinkDialog,connectionPath } from './personal-folder-links';
import { FileDropNotice,useFileDrop } from '../../shared/ui/file-drop';
import { UploadProgressButton } from '../team-drive/upload-progress-button';
import { forgetRecentDocument,recentDocuments,recordRecentDocument } from '../workspace/recent-documents';
import { DriveConnectionLayout } from '../workspace/location-browser';
import { StoragePermissions } from '../settings/storage-permissions';

import { type DriveRoot,type Connection,type Entry,type FolderPage,base } from './personal-model';
import { permissionUrl,useOneDrivePermissions,fileUrl,PreviewDetailsPanel,PreviewMedia,PersonalFileDetails } from './personal-details';
export function PersonalFolder({ accountId, connection, onBack, onChange, initialRoot }: {
  accountId:string; initialRoot?:string; connection: Connection; onBack: () => void; onChange: (connection: Connection) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const { label } = useDriveLocale();
  const [folder, setFolder] = useState<string>();
  const [ancestors,setAncestors]=useState<DriveRoot[]>([]);
  const [rootId, setRootId] = useState<string|undefined>(initialRoot);
  const [adding, setAdding] = useState(false);
  const [filter,setFilter]=useState<'all'|'folder'|'file'>('all');
  const [sortKey,setSortKey]=useState<FileSortKey>('name');
  const [descending,setDescending]=useState(false);
  const [sortedRecent,setSortedRecent]=useState(false);
  const [fileChange,setFileChange]=useState<'name'|'move'|'replace'>();
  const [previewFile,setPreviewFile]=useState<Entry>();
  const [detailsOpen,setDetailsOpen]=useState(false);
  const [selectedFile, setSelectedFile] = useState<string>();
  const [layout, setLayout] = useState<'list'|'grid'>('list');
  const [tab, setTab] = useState<'files'|'recent'>('files');
  const [query, setQuery] = useState('');
  const [recentRevision, setRecentRevision] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const folderDialog = useRef<HTMLDialogElement>(null);
  const trashDialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(false);
  const [folderName, setFolderName] = useState('');
  const [folderError, setFolderError] = useState('');
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [trashTargets, setTrashTargets] = useState<{id:string;name:string;version:string;folder:boolean}[]>([]);
  const [trashErrors, setTrashErrors] = useState<string[]>([]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const lastRow = useRef<HTMLButtonElement>(null);
  const [result, setResult] = useState<FolderPage>();
  const previews=useRef<ReturnType<typeof folderCache<Entry[]>>|null>(null);
  const [previewRows,setPreviewRows]=useState<Entry[]>();
  const scrollPositions=useRef(new Map<string,number>());
  const fileList=useRef<HTMLDivElement>(null);
  function scrollHost(){
    let el:HTMLElement|null=fileList.current;
    while(el){
      if(/auto|scroll/.test(getComputedStyle(el).overflowY)&&el.scrollHeight>el.clientHeight)return el;
      el=el.parentElement;
    }
    return document.scrollingElement;
  }
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uploadWarning, setUploadWarning] = useState('');
  const [uploadProgress,setUploadProgress] = useState<number>();
  const [uploadStep,setUploadStep]=useState<UploadStep>();
  const [uploadBusy,setUploadBusy] = useState(false);
  const [uploadFailure,setUploadFailure] = useState<(UploadFailure & {destination: {folder:string; root:string; label:string}})|null>(null);
  const uploadLock = useRef(false);
  const notify = useContext(OperationNoticeContext);
  const [revision, setRevision] = useState(0);
  const path = connectionPath(connection);
  const google=connection.provider==='google';
  const mybox=connection.provider==='mybox';
  const vendor=mybox?'MYBOX':google?'Google Drive':'OneDrive';
  const [linkDialog,setLinkDialog]=useState<'replace'|'remove'>();
  const roots = connection.roots;
  const root = roots.find(item => item.id === rootId) ?? roots[0];
  const selectedId = root?.id;
  const selecting = adding || !selectedId;
  const oneDrivePermissions=useOneDrivePermissions(path,google||mybox?undefined:selectedId);
  const googleCreate=!selecting && result?.current.id===(folder??selectedId) && result?.syncWritable===true && result.canAddChildren===true;
  const permissions=mybox?{permissions:{canRead:!!result,canCreateFiles:!!result&&!selecting,canCreateFolders:!!result&&!selecting,canTrashFiles:!!result&&!selecting,canEditFiles:!!result&&!selecting}}:google?{permissions:{canRead:!!result,canCreateFiles:googleCreate,canCreateFolders:googleCreate,canEditFiles:!!result && !!(result.syncWritable||result.appFileEdit) && result.entries.some(i=>i.canRename),canTrashFiles:!!result && !!(result.syncWritable||result.appFileEdit) && result.entries.some(i=>i.canTrash)}}:oneDrivePermissions;
  // Keep existing uploads available while permission lookup is unavailable; OneDrive still authorizes the upload.
  const canUploadFiles = permissions?.permissions?.canCreateFiles !== false;
  const canChooseItems = !selecting && tab === 'files' && permissions?.permissions?.canTrashFiles === true;
  const recentScope = connection.provider+':' + accountId + ':' + connection.id + ':' + (selectedId ?? '');
  const locationKey=JSON.stringify([recentScope,folder??selectedId]);
  useEffect(()=>{
    if(selecting||process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW==='true')return;
    const cache=folderCache<Entry[]>();
    previews.current=cache;
    return ()=>{cache.close();previews.current=null;scrollPositions.current.clear()};
  },[recentScope,revision,selecting]);
  useEffect(()=>{
    if(!result&&!previewRows)return;
    const offset=scrollPositions.current.get(locationKey);
    const host=scrollHost();
    if(host&&offset!==undefined)host.scrollTop=offset;
  },[locationKey,result?.current.id,previewRows]);
  const [recent, setRecent] = useState<ReturnType<typeof recentDocuments>>([]);
  useEffect(() => { setRecent(recentDocuments(recentScope)); }, [recentScope, recentRevision]);
  useEffect(() => {
    try { if (localStorage.getItem('cibo.'+connection.provider+'.layout') === 'grid') setLayout('grid'); } catch {}
  }, []);
  const [formatFilter,setFormatFilter]=useState('');
  const [scopeOpen,setScopeOpen]=useState(false);
  const [rootSearch,setRootSearch]=useState(false);
  const [remote,setRemote]=useState<{key:string;entries:Entry[];warning?:string;cursor?:string}>();
  const remoteKey=rootSearch && tab==='files' && !selecting && selectedId && query.trim()
    ? new URLSearchParams({connection:connection.id,root:selectedId,q:query.trim()}).toString():'';
  useEffect(()=>{
    if(!remoteKey)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      api((mybox?path:base)+'/search?'+remoteKey,{signal:controller.signal}).then(data=>{
        if(!controller.signal.aborted)setRemote({key:remoteKey,entries:data.results,cursor:data.cursor,warning:data.failures.map((f:{reason:string})=>f.reason).join(' / ')});
      }).catch(e=>{if(!controller.signal.aborted)setRemote({key:remoteKey,entries:[],warning:e.message})});
    },200);
    return ()=>{clearTimeout(timer);controller.abort()};
  },[remoteKey,revision]);
  const entries = result?.entries ?? previewRows ?? [];
  const normalizedNames=useMemo(()=>new Map(entries.map(item=>[item,item.name.normalize('NFC').toLocaleLowerCase()])),[entries]);
  const needle=query.trim().normalize('NFC').toLocaleLowerCase();
  const currentPath = root ? [root.name,...ancestors.map(item=>item.name)] : [];
  const candidates = (remoteKey ? (remote?.key===remoteKey?remote.entries:[]) : tab === 'files' || selecting ? entries : recent.map<Entry>(item => ({
    ...item, folder:false, size:item.size??null, mimeType:null, createdAt:item.registered_at??null, modifiedAt:null, preview:item.personalPreview??null,
  })));
  const formats=[...new Set(candidates.filter(item=>!item.folder).map(extension))].sort();
  const shown=candidates.filter(item=>!formatFilter||(!item.folder&&extension(item)===formatFilter)).filter(item => (mybox&&!!remoteKey)||!needle||(normalizedNames.get(item)??item.name.normalize('NFC').toLocaleLowerCase()).includes(needle))
    .filter(item=>selecting || filter==='all' || (filter==='folder')===item.folder)
    .sort((a,b)=>{
      if(tab==='recent' && !sortedRecent)return 0;
      if(a.folder!==b.folder)return a.folder?-1:1;
      const delta=sortKey==='size'?(a.size??-1)-(b.size??-1):sortKey==='date'?(a.createdAt??'').localeCompare(b.createdAt??''):
        sortKey==='format'?extension(a).localeCompare(extension(b)) : 0;
      return (descending?-1:1)*(delta || a.name.localeCompare(b.name,'ko',{numeric:true}));
    });
  function extension(item:Entry){return fileType({...item,registered_at:item.createdAt})}
  function sort(key:FileSortKey){setSortedRecent(true);setDescending(key===sortKey?!descending:key==='date'||key==='size');setSortKey(key)}
  const selected=shown.filter(item=>checked.has(item.id));
  function clickEntry(entry:Entry,trigger:HTMLButtonElement){
    if(detailsOpen && !entry.folder && !selecting){
      lastRow.current=trigger;
      setSelectedFile(entry.id);
    }else openItem(entry,trigger);
  }
  function markOpen(entry:Entry){
    if(tab==='files' && selectedId && !entry.folder){
      recordRecentDocument(recentScope,{id:entry.id,name:entry.name,path:remoteKey && root?[root.name]:currentPath,size:entry.size,registered_at:entry.createdAt,personalPreview:entry.preview});
      setRecentRevision(n=>n+1);
    }
  }
  function openItem(entry:Entry,button?:HTMLButtonElement){
    if(entry.available===false)return;
    if(entry.folder){changeFolder(entry.id);return}
    if(google&&selectedId){markOpen(entry);window.open(fileUrl(path,selectedId,entry.id,'open'),'_blank','noopener,noreferrer');return}
    if(button)lastRow.current=button;
    markOpen(entry);
    setSelectedFile(entry.id);
    if(entry.preview)setPreviewFile(entry);else setDetailsOpen(true);
  }
  function pick(id:string,on:boolean){
    setChecked(previous=>{const next=new Set(previous);if(on)next.add(id);else next.delete(id);return next});
    setSelectedFile(undefined);
  }
  function eligible(entry:Entry){return !selecting && entry.available!==false && (!entry.folder || google || mybox || !!entry.trashVersion)}
  function checkbox(entry:Entry){return eligible(entry)?<input type="checkbox" className="catalog-select-file" aria-label={label(entry.name+' 선택','Select '+entry.name)} checked={checked.has(entry.id)} disabled={busy||loading} onChange={e=>pick(entry.id,e.target.checked)}/>:null}
  const listing=usePage(shown,JSON.stringify([locationKey,tab,query,filter,formatFilter,sortKey,descending]));
  const selectable=listing.items.filter(eligible);
  const pageSelection=selectable.filter(item=>checked.has(item.id)).length;
  function selectPage(on:boolean){
    setSelectedFile(undefined);
    setChecked(previous=>{
      const next=new Set(previous);
      for(const entry of selectable)if(on)next.add(entry.id);else next.delete(entry.id);
      return next;
    });
  }
  const inspected = shown.find(item => item.id === (selectedFile??(selected.length===1?selected[0].id:undefined)));
  const detailRows=shown.filter(entry=>entry.available!==false);
  const navigation=inspected && <div className="inspector-navigation">
    <DetailNavigation index={detailRows.findIndex(entry=>entry.id===inspected.id)} count={detailRows.length}
      select={index=>{
        const entry=detailRows[index];
        setSelectedFile(entry.id);
        listing.go(Math.floor(shown.indexOf(entry)/listing.size)+1);
      }}/>
    {mybox && !inspected.folder && !inspected.preview && selectedId ? <>
      <span>{label('이 파일은 미리보기를 지원하지 않습니다.','Preview is unavailable for this file.')}</span>
      <a className="personal-item-link" download={inspected.name}
        href={loading||busy||inspected.available===false?undefined:fileUrl(path,selectedId,inspected.id,'download')}>
        {label('원본 다운로드','Download original')}
      </a>
    </> : <button type="button" disabled={loading||busy||inspected.available===false} onClick={()=>openItem(inspected)}>
      {inspected.folder?label('폴더 열기','Open folder'):label('열기','Open')}
    </button>}
  </div>;
  function showFiles(next: 'files'|'recent') {
    setSelectedFile(undefined);
    setFormatFilter('');setScopeOpen(false);setFileChange(undefined);setQuery('');setRootSearch(false);setFilter('all');setDetailsOpen(false);setPreviewFile(undefined);
    setChecked(new Set());
    setTrashErrors([]);
    setTab(next);
  }
  function changeFolder(next?: string) {
    if(result&&!selecting&&tab==='files')scrollPositions.current.set(locationKey,scrollHost()?.scrollTop??0);
    showFiles('files');
    const index=ancestors.findIndex(i=>i.id===next);
    const child=next && result?.entries.find(i=>i.id===next && i.folder);
    setAncestors(!next || next===selectedId ? [] : index>=0 ? ancestors.slice(0,index+1) : child ? [...ancestors,{id:child.id,name:child.name}] : []);
    setFolder(next);
  }
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (folder) query.set('folder', folder);
    if (selecting) query.set('select', '1');
    else if (selectedId) query.set('root', selectedId);
    setLoading(true);
    setResult(undefined);
    setPreviewRows(undefined);
    const cache=previews.current;
    let finished=false;
    setSelectedFile(undefined);
    setError('');
    async function load(){
      const list=()=>api(path + (google&&selecting?'/picker?':'/folder?')+query,{signal:controller.signal}) as Promise<FolderPage>;
      let first:FolderPage;
      if(!mybox&&cache?.has(locationKey)){
        const preview=cache.read(locationKey);
        const response=await apiResponse(path+'/folder?'+query,{
          signal:controller.signal, headers:{'X-Cibo-Folder-Preview':'1'}
        });
        if(response.headers.get('X-Cibo-Folder-Access')==='verified'){
          void preview.then(rows=>{
            if(rows?.length&&!finished&&!controller.signal.aborted)setPreviewRows(rows);
          });
        }
        const data=await response.json();
        if(data.error)throw new Error(data.error);
        first=data;
      }else first=await list();
      if(!google&&!(mybox&&selecting))return first;
      const seen=new Set<string>(),rows=new Map<string,Entry>();
      let current=first;
      while(true){
        for(const item of current.entries){
          if(rows.has(item.id))throw Error(label('목록이 변경됐습니다. 새로고침하세요.','Listing changed. Refresh the folder.'));
          rows.set(item.id,item);
        }
        if(!current.cursor)break;
        if(seen.has(current.cursor)||seen.size>=100)throw Error(label('목록을 모두 불러오지 못했습니다.','Incomplete folder listing.'));
        seen.add(current.cursor);query.set('cursor',current.cursor);
        current=await list();
      }
      return {...first,entries:[...rows.values()],cursor:null};
    }
    void load().then(data=>{
      if(controller.signal.aborted)return;
      finished=true;
      setPreviewRows(undefined);
      setResult(data);
      if(!mybox&&cache&&data.entries.length<=2000)void cache.write(locationKey,data.entries.map(
        ({id,name,folder,size,mimeType,createdAt,modifiedAt,svnLinked})=>({id,name,folder,size,mimeType,createdAt,modifiedAt,svnLinked,preview:null})
      ));
    }).catch((failure) => {
      if (!controller.signal.aborted) {
        finished=true;
        setPreviewRows(undefined);
        cache?.clear();
        setError(failure.message);
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [folder, path, revision, selecting, selectedId, locationKey]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  async function upload(files: File[], destination: {folder:string; root:string; label:string}) {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setBusy(true);
    setUploadBusy(true);
    setUploadProgress(undefined);
    setUploadFailure(null);
    setUploadWarning('');
    try {
      const issues = await uploadBatch(files, step => {
        setUploadStep(step);
        setUploadProgress(undefined);
      }, async file => {
        if (file.size > 16 * 1024 ** 2)
          throw new Error(label(`파일당 최대 약 ${fileSize(16*1024**2)}까지 올릴 수 있습니다.`, `Files can be up to approx. ${fileSize(16*1024**2)}.`));
        const query = new URLSearchParams({name:file.name, folder:destination.folder, root:destination.root});
        const uploaded = await uploadFile(path + '/upload?' + query, file, setUploadProgress);
        if (uploaded?.immediatelySearchable === false)
          setUploadWarning(label('파일은 업로드됐지만 검색 반영이 지연될 수 있습니다.', 'The file was uploaded. It may take time to appear in search.'));
      });
      if (issues.length) setUploadFailure({issues, target:destination.label, destination});
      const completed = files.length - issues.length;
      if (completed) {
        notify({message:label(`${completed}개 파일을 업로드했습니다.`, `Uploaded ${completed} file(s).`)});
        setRevision(n => n + 1);
      }
    } finally {
      uploadLock.current = false;
      setUploadBusy(false);
      setBusy(false);
    }
  }
  function uploadSelected(files: File[]) {
    if (!result || !selectedId || !canUploadFiles || !files.length || busy || loading || selecting || tab !== 'files') return;
    void upload(files, {folder:result.current.id, root:selectedId, label:[vendor, ...currentPath].join(' / ')});
  }
  function openTrash(items=selected) {
    if(!canChooseItems || !items.length || items.some(item=>!item.trashVersion || (google&&!item.canTrash)))return;
    setTrashTargets(items.map(entry=>({id:entry.id,name:entry.name,version:entry.trashVersion!,folder:entry.folder})));
    trashDialog.current?.showModal();
  }
  async function moveSelectedToTrash() {
    if (!selectedId || busy) return;
    setBusy(true);
    setTrashErrors([]);
    const removed = new Set<string>();
    const failures: string[] = [];
    try {
      for (const item of trashTargets) {
        if (!mounted.current) break;
        try {
          await api(permissionUrl(path, selectedId, item.id, item.folder ? 'folder' : 'file'), {method:'DELETE',headers:{'If-Match':item.version}});
          removed.add(item.id);
          for (const connected of roots)
            forgetRecentDocument(connection.provider+':' + accountId + ':' + connection.id + ':' + connected.id, item.id);
        } catch (failure) {
          failures.push(item.name + ' · ' + (failure as Error).message);
          if ((failure as {status?:number}).status === 429) break;
        }
      }
      if (!mounted.current) return;
      setResult(previous => previous && {...previous,entries:previous.entries.filter(entry => !removed.has(entry.id))});
      setChecked(previous => new Set([...previous].filter(id => !removed.has(id))));
      setSelectedFile(previous => previous && removed.has(previous) ? undefined : previous);
      setTrashErrors(failures);
      if (removed.size) {
        setRevision(n=>n+1);
        setRecentRevision(n=>n+1);
        const containsFolder = trashTargets.some(item => item.folder && removed.has(item.id));
        notify({message:containsFolder
          ? label(`${removed.size}개 항목을 ${vendor} 휴지통으로 이동했습니다.`,`Moved ${removed.size} item(s) to the ${vendor} recycle bin.`)
          : label(`${removed.size}개 파일을 ${vendor} 휴지통으로 이동했습니다.`,`Moved ${removed.size} file(s) to the ${vendor} recycle bin.`)});
      }
    } finally {
      if (mounted.current) {
        trashDialog.current?.close();
        setBusy(false);
      }
    }
  }
  async function createFolder(event:FormEvent) {
    event.preventDefault();
    if (!selectedId || !result || !folderName.trim() || busy || loading || !permissions?.permissions?.canCreateFolders) return;
    setBusy(true);
    setFolderError('');
    try {
      await post(path + '/folders?' + new URLSearchParams({root:selectedId}), {parent:result.current.id,name:folderName.trim()});
      folderDialog.current?.close();
      setChecked(new Set());
      setRevision(n=>n+1);
      notify({message:label(vendor+'에 폴더를 만들었습니다.','Created a folder in '+vendor+'.')});
    } catch (failure) {
      setFolderError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function itemMenu(entry:Entry){
    if(!selectedId || selecting)return null;
    if(entry.available===false)return <small>{label('제한','Restricted')}</small>;
    const edit=tab==='files' && (mybox||!entry.folder) && (!google||entry.canRename) && entry.trashVersion && permissions?.permissions?.canEditFiles;
    function change(mode:'move'|'name'|'replace'){setChecked(new Set([entry.id]));setFileChange(mode)}
    return <PersonalRowMenu id={entry.id} google={google} hidePreview={mybox&&!entry.folder&&!entry.preview} name={entry.name} folder={entry.folder} open={()=>openItem(entry)}
      inspect={()=>{setSelectedFile(entry.id);setDetailsOpen(true)}}
      original={mybox||entry.folder?undefined:fileUrl(path,selectedId,entry.id,'open')} download={entry.folder||google?undefined:fileUrl(path,selectedId,entry.id,'download')}
      rename={edit?()=>change('name'):undefined} replace={mybox&&edit&&!entry.folder?()=>change('replace'):undefined} move={edit&&!google&&!mybox?()=>change('move'):undefined}
      trash={canChooseItems&&(!google||entry.canTrash)&&entry.trashVersion?()=>openTrash([entry]):undefined}/>;
  }
  const svn=useGoogleSvn(google&&selectedId&&!selecting&&result&&!result.svnBlocked&&tab==='files'&&result.current.id===(folder??selectedId)
    ?{path,root:selectedId,folder:result.current.id,name:result.current.name,binding:result.svn,syncWritable:result.syncWritable}:undefined,revision);
  const commitIds=selected.filter(item=>svn.outgoing.has(item.id)&&!item.folder&&item.available!==false).map(item=>item.id);
  const svnPanel=svn.target&&<GoogleSvnBar key={JSON.stringify([svn.target.folder,svn.target.binding?.id])} model={svn} changed={()=>setRevision(n=>n+1)}
    reviewChanged={(id,reviewEnabled)=>setResult(prev=>prev?.svn?.id===id?{...prev,svn:{...prev.svn,reviewEnabled}}:prev)}/>;
  const fileDrop = useFileDrop(Boolean(result && selectedId && canUploadFiles && !selecting && !busy && !loading && tab === 'files'), uploadSelected);
  const title = root && !selecting ? vendor+' · ' + root.name : mybox?label('MYBOX 폴더 선택','Choose a MYBOX folder'):google?label('Google Drive 폴더 선택','Choose a Google Drive folder'):label('OneDrive 폴더 선택','Select a OneDrive folder');
  return <DriveLabelScope current={result?.current??{id:'',name:''}} enabled={!!result&&!selecting&&!!selectedId&&tab==='files'&&!loading&&!remoteKey} items={result?.entries??[]} personal={{provider:connection.provider,drive:connection.id,root:selectedId??''}} revision={revision}>
  <DriveConnectionLayout
    connection={!selecting && root ? {id:root.id,name:title,provider:vendor,personal:true} : undefined}
    management={close => root && <details className="personal-connection-management">
        <summary>{label('폴더 연결 관리','Manage folder connections')}</summary>
        <div className="personal-actions">
        <button type="button" disabled={busy} onClick={onBack}>{label('연결 관리로 돌아가기', 'Back to connections')}</button>
        {roots.length > 1 && <label>
          {label('연결된 폴더','Connected folder')}
          <Dropdown value={root.id} disabled={busy} onChange={event => { close(); setRootId(event.target.value); changeFolder(); }}>
            {roots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Dropdown>
        </label>}
        <button type="button" disabled={busy||roots.length>=8} onClick={() => { close(); changeFolder(); setAdding(true); }}>
          <Plus size={16} aria-hidden />{label('연결할 폴더 추가','Add existing folder connection')}
        </button>
        <button type="button" disabled={busy} onClick={()=>{close();setLinkDialog('replace')}}>{label('이 폴더 연결 변경','Change this folder')}</button>
        <button type="button" disabled={busy} onClick={()=>{close();setLinkDialog('remove')}}>{label('이 폴더 연결 해제','Disconnect this folder')}</button>
        {!mybox&&<a href={google?'https://drive.google.com/drive/trash':'https://onedrive.live.com/recycle'} target="_blank" rel="noreferrer">{label(vendor+' 휴지통 열기','Open '+vendor+' trash')}</a>}
        </div>
      </details>}
    permissions={root && <StoragePermissions syncWrite={google?(svn.result?.writable??result?.syncWritable):undefined}
      read={permissions ? permissions.permissions?.canRead ?? null : undefined}
      createFile={permissions ? permissions.permissions?.canCreateFiles ?? null : undefined}
      createFolder={permissions ? permissions.permissions?.canCreateFolders ?? null : undefined}
      edit={permissions ? permissions.permissions?.canEditFiles ?? null : undefined} remove={permissions ? permissions.permissions?.canTrashFiles ?? null : undefined} />}>
    {trigger => <WorkspacePage driveList={!selecting} title={title} scene="personal" dragHandlers={fileDrop.handlers}
      breadcrumb={!selecting && root && <nav className="crumbs personal-path" aria-label={label('원본 폴더 경로','Original folder path')}>
        <span><TeamDrivePicker personal roots={roots.map(r=>({id:r.id,folderName:vendor+' · '+r.name,provider:vendor}))}
          current={root.id} disabled={busy||loading} choose={id=>{setRootId(id);changeFolder()}}/></span>
        {ancestors.map((i,index)=><span key={i.id}><ChevronRight size={14} aria-hidden/>{index===ancestors.length-1?<span aria-current="page" title={i.name}>{i.name}</span>:<button title={i.name} disabled={busy||loading} onClick={()=>changeFolder(i.id)}>{i.name}</button>}</span>)}
      </nav>}
      driveActions={{tab,changeTab:showFiles,readOnly:google?(!result?.appFileEdit&&(svn.result?.writable??result?.syncWritable)===false):!canUploadFiles&&!permissions?.permissions?.canCreateFolders&&!permissions?.permissions?.canEditFiles,connection:trigger,extra:<>{!svn.target?.binding&&svnPanel}<FolderLabelMenu/></>,
        create: !selecting && tab==='files' && (canUploadFiles || permissions?.permissions?.canCreateFolders) && <>
            {permissions?.permissions?.canCreateFolders && <button disabled={busy||loading||!result} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');setFolderName('');setFolderError('');folderDialog.current?.showModal()}}><FolderPlus size={16}/>{label('새 폴더','New folder')}</button>}
            {canUploadFiles && <button disabled={busy||loading||!result} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');picker.current?.click()}}><Plus size={16}/>{label('파일 올리기','Upload file')}</button>}
        </>}}>
      {/* MYBOX uses svnBlocked to indicate that SVN is unavailable. */}
      {google && !selecting && !loading && selectedId && tab === 'files' && result?.svnBlocked &&
        result.current.id === (folder ?? selectedId) && <small>{label('이 폴더는 다른 시작 폴더의 SVN 연결에 포함되어 있습니다.', 'This folder is covered by an SVN connection in another drive root.')}</small>}
      <CurrentLabels/>
      {svn.target?.binding&&svnPanel}
      {root&&linkDialog&&<FolderLinkDialog entry={connection} choice={{mode:linkDialog,root}} close={()=>setLinkDialog(undefined)} saved={updated=>{
        const index=roots.findIndex(r=>r.id===root.id);
        onChange(updated);setLinkDialog(undefined);setRootId(updated.roots[index]?.id??updated.roots[0]?.id);changeFolder();
      }}/>}
      <div className={selecting?"personal-file-tools workspace-action-bar":"tools drive-controls workspace-action-bar"} data-filters-open={scopeOpen}>
        <div className={selecting?undefined:"file-search-controls"}>
        {selecting ? <>
          <button type="button" disabled={busy} onClick={onBack}>
            <ArrowLeft size={16} aria-hidden />{label('연결 관리로 돌아가기','Back to connections')}
          </button>
          {result && <button type="button" className="primary" disabled={busy || loading || ((google&&!result.parentId)||(mybox&&!result.current.id))||roots.some(r=>r.id===result.current.id)} onClick={() => void run(async () => {
            const updated = await post(path + '/root', {folder:result.current.id,add:true});
            onChange(updated);
            setRootId(result.current.id);
            changeFolder();
            setAdding(false);
          })}>{label('이 폴더 연결','Connect this folder')}</button>}
          {root && <button type="button" disabled={busy} onClick={() => { changeFolder(); setAdding(false); }}>
            {label('취소','Cancel')}
          </button>}
        </> : selected.length ? <div className="personal-bulk-actions" role="group" aria-label={localizedUi("ui.selected-item-actions")}>
        {selected.length===1 && (!mybox||selected[0].folder||selected[0].preview) && <button disabled={busy} onClick={e=>openItem(selected[0],e.currentTarget)}><Eye size={16}/>{selected[0].folder?localizedUi("ui.open-folder-2"):localizedUi("ui.preview")}</button>}
        <LabelButton items={selected}/>
        {selectedId && selected.every(i=>!i.folder) && <>
          <button disabled={busy} onClick={()=>void navigator.clipboard.writeText(selected.map(i=>new URL(fileUrl(path,selectedId,i.id,'open'),location.origin).href).join('\n')).then(()=>notify({message:'링크를 복사했습니다.'})).catch(()=>setError('링크를 복사할 수 없습니다.'))}><LocalizedUiText id="ui.copy-link"/></button>
          {!google&&(selected.length===1?<a href={fileUrl(path,selectedId,selected[0].id,'download')} download={selected[0].name}><LocalizedUiText id="ui.download"/></a>:
            <button disabled={busy} onClick={()=>void run(()=>downloadZip(selected.map(i=>({name:i.name,path:fileUrl(path,selectedId,i.id,'download').slice('/api/'.length)})),'개인 문서.zip'))}><LocalizedUiText id="ui.download-zip-2"/></button>)}
        </>}
        {tab==='files' && permissions?.permissions?.canEditFiles && selected.every(i=>(mybox||!i.folder) && i.trashVersion && (!google||i.canRename)) && <>
          {selected.length===1 && <button disabled={busy} onClick={()=>setFileChange('name')}><LocalizedUiText id="ui.rename"/></button>}
          {mybox&&selected.length===1&&!selected[0].folder&&<button disabled={busy} onClick={()=>setFileChange('replace')}>{label('파일 교체','Replace file')}</button>}
          {!google&&!mybox&&<button disabled={busy} onClick={()=>setFileChange('move')}><LocalizedUiText id="ui.move"/></button>}
        </>}
        {canChooseItems && selected.every(item=>item.trashVersion && (!google||item.canTrash)) && <>
        <button type="button" disabled={busy || !checked.size} onClick={()=>openTrash()}>
          <Trash2 size={16} aria-hidden />{label(`선택한 ${checked.size}개 삭제`,`Delete ${checked.size} selected`)}
        </button>
        </>}
        {!busy&&!loading&&selected.length===1&&svn.updateButton(selected[0],false)}
        {!!commitIds.length && <>
          {selected.length>commitIds.length&&<small><LocalizedUiText id="ui.exclude-from-commit"/> {selected.length-commitIds.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></small>}
          {commitIds.length>100&&<small><LocalizedUiText id="ui.select-up-to-100-items"/></small>}
          <button type="button" className="svn-primary" disabled={busy||loading||commitIds.length>100} onClick={()=>svn.requestCommit(commitIds)}><LocalizedUiText id="ui.svn-commit"/> {commitIds.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></button>
        </>}
        {checked.size > 0 && <button type="button" disabled={busy} onClick={() => setChecked(new Set())}>{label('선택 해제','Clear selection')}</button>}

      </div> : <DriveTypes value={['all','folder','file'].indexOf(filter)} onChange={i=>{setFilter((['all','folder','file'] as const)[i]);setChecked(new Set());setSelectedFile(undefined)}}/>}
        {selecting && result?.parentId && <button type="button" disabled={busy || loading}
          onClick={() => changeFolder(mybox?ancestors.at(-2)?.id:result.parentId ?? undefined)}><ArrowLeft size={16} aria-hidden />{label('상위 폴더','Parent folder')}</button>}
        {!selecting&&!selected.length&&<DriveSearch value={query} name={google?label('현재 폴더 검색','Search current folder'):label('파일 이름 검색','Search filenames')}
          onChange={v=>{setQuery(v);setChecked(new Set())}} expanded={scopeOpen} toggle={()=>setScopeOpen(v=>!v)} count={Number(rootSearch)+Number(!!formatFilter)}/>}
        </div>
        {!selecting&&scopeOpen&&!selected.length&&<div className="drive-filter-fields">
          {!google && tab==='files' && <Dropdown className="form-select drive-search-scope" aria-label={localizedUi("ui.file-search-scope")} value={rootSearch?'root':'folder'} onChange={event=>{setRootSearch(event.target.value==='root');setFormatFilter('');setChecked(new Set())}}>
            <option value="folder"><LocalizedUiText id="ui.current-folder"/></option><option value="root"><LocalizedUiText id="ui.all-linked-folders"/></option></Dropdown>}
          <Dropdown className="form-select" aria-label={label('파일 형식','File format')} value={formatFilter} onChange={e=>setFormatFilter(e.target.value)}>
            <option value="">{label('모든 형식','All formats')}</option>
            {[...new Set([...formats,...(formatFilter?[formatFilter]:[])])].map(f=><option key={f}>{f}</option>)}
          </Dropdown>
        </div>}
        {!selecting && <DriveDisplay disabled={busy||loading} refresh={()=>{setChecked(new Set());setRevision(n=>n+1)}} sortKey={sortKey} sort={sort} descending={descending} reverse={()=>{setSortedRecent(true);setDescending(!descending)}}
          grid={layout==='grid'} layout={next=>{setLayout(next);try { localStorage.setItem('cibo.'+connection.provider+'.layout', next); } catch {}}}
          details={detailsOpen} toggleDetails={()=>setDetailsOpen(!detailsOpen)}>
          {tab === 'files' && result && canUploadFiles && <>
            {uploadBusy && <UploadProgressButton state="pending" disabled onClick={()=>{}}/>}
            <input type="file" multiple hidden ref={picker} aria-label={label('파일 업로드','Upload file')} disabled={busy || loading}
              onChange={event => {
                uploadSelected(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }} />
          </>}
        </DriveDisplay>}
      </div>
      {trashErrors.length > 0 && <div role="alert">
        <p>{label('일부 항목을 휴지통으로 옮기지 못했습니다.','Some items could not be moved to the recycle bin.')}</p>
        <ul>{trashErrors.map(message=><li key={message}>{message}</li>)}</ul>
      </div>}
      {fileDrop.active && <FileDropNotice>{label('이 폴더에 파일 놓기','Drop files in this folder')}</FileDropNotice>}
      {selecting && <p className="personal-muted">{label('이 폴더와 하위 항목을 Cibo Drive에서 사용할 수 있습니다.', 'Cibo Drive can access this folder and its descendants.')}</p>}
      {error && <div role="alert"><UiMessage text={error}/><button type="button" onClick={onBack}>{label('연결 관리 · 인증 갱신','Manage connection · Renew authentication')}</button></div>}
      {remoteKey && (remote?.key!==remoteKey?<p role="status">{vendor} <LocalizedUiText id="ui.searching"/></p>:remote.warning && <p role="alert">{remote.warning}</p>)}
      {uploadWarning && <p role="status">{uploadWarning}</p>}
      {loading && previewRows && <small aria-live="polite">{label('최근 목록 표시 중 · 변경 확인 중…','Showing recent listing · Checking for changes…')}</small>}
      {loading && !previewRows && <ContentSkeleton layout={layout} label={label('폴더를 불러오는 중…', 'Loading folder…')}/>}
      <UploadFeedback step={uploadStep} failure={uploadFailure} progress={uploadProgress} busy={uploadBusy}
        retry={()=>{if(uploadFailure) void upload(uploadFailure.issues.map(issue=>issue.file), uploadFailure.destination);}}
        dismiss={()=>setUploadFailure(null)} />
      {busy && !uploadBusy && <p role="status">{label(vendor+' 요청을 처리하는 중…', 'Working with '+vendor+'…')}</p>}
      {fileChange && root && selected.length>0 && <PersonalFileChange mode={fileChange} items={selected} path={path} root={{...root,folder:true}}
        close={()=>setFileChange(undefined)} changed={(ids,message)=>{setChecked(prev=>new Set([...prev].filter(id=>!ids.includes(id))));setRevision(n=>n+1);ids.forEach(id=>forgetRecentDocument(recentScope,id));setRecentRevision(n=>n+1);notify({message:message??ids.length+'개 항목을 변경했습니다.'})}}/>}
      {previewFile?.preview && selectedId && <PersonalDocumentPreview key={selectedId+previewFile.id} type={previewFile.preview} name={previewFile.name} url={fileUrl(path,selectedId,previewFile.id,'preview')} original={fileUrl(path,selectedId,previewFile.id,'open')} toggleInfo={()=>setDetailsOpen(!detailsOpen)}
        information={detailsOpen?<PersonalFileDetails thumbnailOnly entry={previewFile} root={selectedId} path={path} location={(remoteKey && root?[root.name]:currentPath).join(' / ')} onClose={()=>setDetailsOpen(false)}/>:undefined}
        media={previewFile.preview!=='docx' && <PreviewMedia src={fileUrl(path,selectedId,previewFile.id,'preview')} alt={previewFile.name} pdf={previewFile.preview==='pdf'}/>} close={()=>{setPreviewFile(undefined);lastRow.current?.focus()}}/>}
      {(result || previewRows || tab === 'recent') && <div ref={fileList} inert={!!previewRows} className="personal-split" data-preview={detailsOpen}>
        <div className="personal-file-list" data-layout={selecting ? 'list' : layout} aria-busy={loading}>
          {!selecting && selectedId && layout==='list' && shown.length>0 ? <FileTable team personalListing writable={false} sortKey={sortKey} descending={descending} sort={sort}
            rows={listing.items.map(item=>({...item,registered_at:item.createdAt}))} thumbnailSrc={item=>item.folder||google||mybox||previewRows?undefined:fileUrl(path,selectedId,item.id,'thumbnail')}
            rowProps={item=>({'data-inspected':detailsOpen&&selectedFile===item.id||undefined,'data-catalog-selected':checked.has(item.id)||undefined} as React.HTMLAttributes<HTMLElement>)}
            selection={item=>checkbox(item)} selectAll={<input type="checkbox" aria-label={localizedUi("ui.select-all")} checked={!!selectable.length && pageSelection===selectable.length}
              ref={el=>{if(el)el.indeterminate=pageSelection>0&&pageSelection<selectable.length}} onChange={e=>selectPage(e.target.checked)}/>}
            open={(item,body)=>{const commitButton=!loading&&(svn.updateButton(item)||svn.commitButton(item));return <><button disabled={loading||item.available===false} aria-label={item.name} aria-description={item.svnLinked?label('SVN 연결됨','Connected to SVN'):undefined} title={item.svnLinked?item.name+' · SVN':item.name} onClick={e=>clickEntry(item,e.currentTarget)}>{body}</button>{commitButton||(!loading&&svn.target?.binding&&svn.badge(item))}</>}}
            actions={itemMenu}/>
          : !selecting && selectedId && layout==='grid' ? <ul className="items grid">
            {listing.items.map(entry => <li key={entry.id} className="file-grid-card" data-inspected={detailsOpen&&entry.id===selectedFile||undefined} data-picked={checked.has(entry.id) || undefined}>
              {eligible(entry) && <label className="td-tile-pick">{checkbox(entry)}</label>}
              <button type="button" aria-label={entry.name} aria-description={entry.svnLinked?label('SVN 연결됨','Connected to SVN'):undefined} title={entry.svnLinked?entry.name+' · SVN':entry.name} disabled={busy || loading||entry.available===false}
                onClick={event=>clickEntry(entry,event.currentTarget)}>
                <span className={entry.folder?'file-icon folder':'file-icon doc'}>
                  {entry.folder ? <span className="cover-glyph" data-svn={entry.svnLinked||undefined}><DriveFolderIcon size={74} /></span>
                    : <span className="personal-provider-icon personal-thumb"><DocumentArt name={entry.name} src={google||mybox||previewRows?undefined:fileUrl(path,selectedId,entry.id,'thumbnail',true)}/></span>}
                </span>
                <strong className="filename">{entry.name}</strong>
                <LabelMarks item={entry}/>
                {!entry.folder&&<span className="kind">{[entry.name.split('.').at(-1)?.toUpperCase(),entry.size!=null && fileSize(entry.size)].filter(Boolean).join(' · ')}</span>}
              </button>
              <footer className="file-grid-footer">
                <span>{entry.createdAt ? label('등록 ','Added ')+new Date(entry.createdAt).toLocaleDateString(label('ko-KR','en-US')) : '—'}</span>
                {!loading&&svn.target?.binding&&(svn.updateButton(entry)||svn.commitButton(entry)||svn.badge(entry))}
                {itemMenu(entry)}
              </footer>
            </li>)}
          </ul> : listing.items.map(entry => <div key={entry.id} className="personal-file-select-row">
            <button type="button" className="personal-file-row" data-folder={entry.folder} title={entry.name}
              disabled={busy || loading||entry.available===false} onClick={event=>clickEntry(entry,event.currentTarget)}>
              <span className="personal-card-title"><DriveFolderIcon size={20} /><strong>{entry.name}</strong></span>
              <small aria-hidden="true">{label('폴더','Folder')}</small>
            </button>
          </div>)}{!shown.length && !loading && (!remoteKey || remote?.key===remoteKey) && <p>{query||formatFilter ? label('불러온 항목에서 일치하는 파일이 없습니다.','No matches in the loaded items.')
            : tab === 'recent' ? label('최근 열어본 파일이 없습니다.','No recently opened files.')
            : label('이 폴더가 비어 있습니다.','This folder is empty.')}</p>}
          {listing.controls}
        </div>
        {!previewFile && detailsOpen && inspected && !inspected.folder && selectedId && <PersonalFileDetails navigation={navigation} key={selectedId + inspected.id} entry={inspected} path={path} root={selectedId}
          location={tab === 'recent' ? recent.find(item => item.id === inspected.id)?.path.join(' / ') : (remoteKey && root?[root.name]:currentPath).join(' / ')}
          onClose={() => { setDetailsOpen(false);setSelectedFile(undefined); lastRow.current?.focus(); }} />}
        {detailsOpen && (!inspected || inspected.folder) && <PreviewDetailsPanel onClose={()=>setDetailsOpen(false)}>
          {navigation}
          <h3>{inspected?.name || (selected.length?selected.length+localizedUi("ui.selected-2"):result?.current.name)}</h3>
          <LabelDetails items={inspected?[inspected]:selected}/>{inspected?.folder && <p>{currentPath.join(' / ')}</p>}
        </PreviewDetailsPanel>}
      </div>}
      {mybox && remoteKey && remote?.key===remoteKey && remote.cursor && <button type="button" disabled={busy} onClick={()=>void run(async()=>{
        const data=await api(path+'/search?'+remoteKey+'&cursor='+encodeURIComponent(remote.cursor!));
        setRemote(prev=>prev?.key===remoteKey?{...prev,cursor:data.cursor,entries:[...prev.entries,...data.results]}:prev)
      })}>{label('검색 결과 더 보기','More search results')}</button>}
      {!remoteKey && tab === 'files' && result?.cursor && (
        <button type="button" disabled={busy || loading} onClick={() => void run(async () => {
          const query = new URLSearchParams({ folder: result.current.id, cursor: result.cursor! });
          if (selecting) query.set('select', '1');
          else if (selectedId) query.set('root', selectedId);
          const next: FolderPage = await api(path + '/folder?' + query);
          setResult({ ...next, entries: [...new Map([...result.entries, ...next.entries].map((entry) => [entry.id, entry])).values()] });
        })}>{label('더 불러오기', 'Load more')}</button>
      )}
      <dialog ref={folderDialog} className="ux-dialog" aria-labelledby="onedrive-folder-title"
        onCancel={event => { if (busy) event.preventDefault(); }}>
        <form onSubmit={createFolder}>
          <h2 id="onedrive-folder-title">{label('새 폴더','New folder')}</h2>
          <label>{label('폴더 이름','Folder name')}<input autoFocus required maxLength={200} disabled={busy}
            value={folderName} onChange={event => setFolderName(event.target.value)} /></label>
          {folderError && <p role="alert">{folderError}</p>}
          <footer>
            <button type="button" disabled={busy} onClick={() => folderDialog.current?.close()}>{label('취소','Cancel')}</button>
            <button className="primary" type="submit" disabled={busy || !folderName.trim()}>{label('만들기','Create')}</button>
          </footer>
        </form>
      </dialog>
      <dialog ref={trashDialog} className="ux-dialog" aria-labelledby="onedrive-bulk-trash-title"
        onCancel={event => { if (busy) event.preventDefault(); }}>
        <h2 id="onedrive-bulk-trash-title">{label('선택한 항목을 '+vendor+' 휴지통으로 이동할까요?','Move the selected items to the '+vendor+' recycle bin?')}</h2>
        {trashTargets.some(item => item.folder) && <p>{label('선택한 폴더의 하위 항목도 함께 이동합니다.', 'Contents of selected folders will also be moved.')}</p>}
        <ul className="personal-trash-targets">{trashTargets.map(item => <li key={item.id}>{item.name}</li>)}</ul>
        <footer>
          <button type="button" autoFocus disabled={busy} onClick={() => trashDialog.current?.close()}>{label('취소','Cancel')}</button>
          <button type="button" disabled={busy || !trashTargets.length} onClick={()=>void moveSelectedToTrash()}>{busy
            ? label('이동 중…','Moving…') : label('휴지통으로 이동','Move to recycle bin')}</button>
        </footer>
      </dialog>
    </WorkspacePage>}
  </DriveConnectionLayout></DriveLabelScope>;
}
