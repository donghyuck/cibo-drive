import { PersonalMail } from './personal-mail';
import { DriveFolderIcon } from './drive-folder-icon';
import { PluginBrowseActions, PluginConnectDialog, PluginConnectionProgress, PluginConnectionRow, PluginDirectoryEmpty, PluginDirectoryPage, PluginDirectoryToolbar, directoryProviders, type PluginCategory, type PluginView } from './plugin-directory';
import { PersonalSvn } from './personal-svn';
import {TeamDrivePicker} from './team-drive-picker';
import {downloadZip} from './download-zip';
import { DocumentArt, DocumentIcon } from './document-art';
import { ArrowLeft, ArrowUpRight, ChevronRight, Cloud, FolderPlus, Plus, SlidersHorizontal, ArrowDownAZ, ArrowUpZA, Search, RefreshCw, PanelRight, Eye, Trash2, X } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, apiResponse, filePreviewUrl, post, uploadFile } from './drive-api';
import { useDriveLocale } from './drive-language';
import {PersonalRowMenu} from './personal-row-menu';
import {PersonalFileChange} from './personal-file-change';
import {PersonalDocumentPreview} from './personal-document-preview';
import {FileTable,type FileSortKey,fileSize} from './file-table';
import { UploadFeedback, type UploadFailure } from './upload-feedback';
import { OperationNoticeContext } from './operation-toast';
import {WorkspaceHero} from './workspace-hero';
import { ContentSkeleton } from './content-skeleton';
import { LoadingStatus } from './loading-status';
import { FileInformation } from './file-information';
import { WorkspacePage } from '../design-preview/workspace-page';
import { OneDriveLogo } from '../design-preview/onedrive-logo';
import { FileDropNotice, useFileDrop } from '../design-preview/file-drop';
import { FileLayoutSwitch } from './workspace-buttons';
import { UploadProgressButton } from './upload-progress-button';
import { forgetRecentDocument, recentDocuments, recordRecentDocument } from './recent-documents';
import { DriveConnectionLayout } from '../design-preview/location-browser';
import { StoragePermissions } from './storage-permissions';

export type PersonalWorkspace = 'plugins' | 'personal' | 'storage-search';
type DriveRoot = { id: string; name: string };
export type Connection = { id: string; provider: 'onedrive'; configured: boolean; rootName: string | null; roots: DriveRoot[] };
type Catalog = { providers: { id: string; configured: boolean }[]; connections: Connection[] };
type Entry = {
  id: string; name: string; folder: boolean; size: number | null;
  trashVersion?: string | null;
  mimeType: string | null; createdAt: string | null; modifiedAt: string | null; preview: 'docx' | 'image' | 'pdf' | null;
};
type FolderPage = { current: Entry; parentId: string | null; entries: Entry[]; cursor: string | null };
type SearchHit = { id: string; name: string; location: string[]; href: string; source: string };
type SearchResult = {
  results: SearchHit[];
  failures: { source: string; reason: string }[];
};
const base = 'personal-drives';
const connectionName = (connection: Connection) => connection.rootName ? 'OneDrive · ' + connection.rootName : 'OneDrive';

export function PersonalDriveWorkspace({ mode, active: workspaceActive, accountId, onMode, notice, initialConnection, initialRoot, onConnections }: {
  mode: PersonalWorkspace;
  active: boolean;
  accountId:string;
  initialConnection?:string;initialRoot?:string;
  onMode: (mode: PersonalWorkspace) => void;
  onConnections: (connections: Connection[]) => void;
  notice: 'connected' | 'denied' | 'failed' | null;
}) {
  const { label } = useDriveLocale();
  const notify = useContext(OperationNoticeContext);
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<string|undefined>(initialConnection);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pluginTab, setPluginTab] = useState<PluginView>(notice === 'connected' ? 'connected' : 'browse');
  const [oneDriveDialog, setOneDriveDialog] = useState<string>();
  const [disconnect, setDisconnect] = useState<string>();
  const [pluginFilters, setPluginFilters] = useState<Record<PluginView, { query: string; category: PluginCategory }>>({
    browse: { query: '', category: 'all' },
    connected: { query: '', category: 'all' },
  });
  const [settings, setSettings] = useState<{ category: Exclude<PluginCategory, 'all'>; id: string; name: string }>();
  const { query: pluginQuery, category: pluginCategory } = pluginFilters[pluginTab];
  function changeFilters(change: Partial<(typeof pluginFilters)[PluginView]>) {
    setSettings(undefined);
    setPluginFilters((current) => ({ ...current, [pluginTab]: { ...current[pluginTab], ...change } }));
  }
  function viewPlugins(view: PluginView) {
    if (view === pluginTab) return;
    setSettings(undefined);
    setPluginTab(view);
  }
  function browseConnections(category: PluginCategory = 'all', query = '') {
    setPluginFilters((current) => ({ ...current, browse: { query, category } }));
    viewPlugins('browse');
  }
  function showNewConnection() {
    setPluginFilters((current) => ({ ...current, connected: { query: '', category: 'all' } }));
    viewPlugins('connected');
  }
  const matched = directoryProviders.filter((item) =>
    (pluginCategory === 'all' || item.category === pluginCategory) &&
    pluginQuery.toLowerCase().trim().split(/\s+/).every((word) => item.terms.toLowerCase().includes(word)));
  const showOneDrive = settings ? settings.category === 'storage' : matched.some((item) => item.id === 'onedrive');
  const showSvn = settings ? settings.category === 'version' : matched.some((item) => item.id === 'svn');
  const mailProviders = (settings?.category === 'mail' ? directoryProviders : matched)
    .flatMap(({ id }) => id === 'naver' || id === 'bizbee' ? [id] : []);
  const showMail = settings ? settings.category === 'mail' : mailProviders.length > 0;
  function managePlugin(category: Exclude<PluginCategory, 'all'>, query = '', id?: string) {
    const name = category === 'storage' ? 'Microsoft OneDrive'
      : category === 'version' ? 'Apache Subversion (SVN)'
        : query === 'naver' ? label('네이버 메일', 'NAVER Mail') : label('Bizbee 메일', 'Bizbee Mail');
    if (id) setSettings({ category, id, name });
    else setPluginFilters((current) => ({ ...current, connected: { category, query } }));
    setPluginTab('connected');
  }
  function closeSettings() {
    setSettings(undefined);
    setError('');
    setDisconnect(undefined);
  }
  useEffect(() => {
    const controller = new AbortController();
    api(base, { signal: controller.signal }).then(setCatalog).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, []);
  useEffect(() => { if (catalog) onConnections(catalog.connections); }, [catalog, onConnections]);
  const open = (id: string) => {
    setSelected(id);
    onMode('personal');
  };
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  function connectOneDrive(providerId: string) {
    void run(async () => {
      const {url} = await post(base + '/start', {provider:providerId});
      window.location.assign(url);
    });
  }
  async function removeConnection(id: string) {
    await api(base + '/' + id, { method: 'DELETE' });
    setCatalog((current) => current && { ...current, connections: current.connections.filter((entry) => entry.id !== id) });
    if (selected === id) setSelected(undefined);
    setDisconnect(undefined);
    if (settings?.id === id) closeSettings();
  }
  const oneDriveConnection = catalog?.connections.length === 1 ? catalog.connections[0] : undefined;
  const active = catalog?.connections.find((item) => item.id === selected);
  if (mode === 'plugins') {
    const content = <>
    {!settings && <PluginDirectoryToolbar view={pluginTab} category={pluginCategory} query={pluginQuery}
      onView={viewPlugins} onCategory={(category) => changeFilters({ category })} onQuery={(query) => changeFilters({ query })}/>}
    {!settings && notice && <p role={notice === 'connected' ? 'status' : 'alert'}>
      {notice === 'connected' ? label('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.', 'OneDrive is connected. Select a folder to use.')
        : notice === 'denied' ? label('OneDrive 연결을 취소했습니다.', 'OneDrive connection canceled.')
          : label('OneDrive 연결에 실패했습니다. 다시 시도하세요.', 'Could not connect OneDrive. Try again.')}
    </p>}
    {error && !oneDriveDialog && <p role="alert">{error}</p>}
    {oneDriveDialog && <PluginConnectDialog title="Microsoft OneDrive"
      icon={<OneDriveLogo />} busy={busy} onClose={() => { setOneDriveDialog(undefined); setError(''); }}>
      <p>{label('Microsoft에 로그인한 뒤 Cibo Drive에서 사용할 폴더를 선택하세요.', 'Sign in to Microsoft, then choose the folders to use in Cibo Drive.')}</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="plugin-connect-primary preview-primary" disabled={busy} onClick={() => connectOneDrive(oneDriveDialog)}>
        {busy ? <PluginConnectionProgress>{label('로그인 화면을 여는 중…', 'Opening Microsoft sign-in…')}</PluginConnectionProgress>
          : label('연결', 'Connect')}
      </button>
    </PluginConnectDialog>}
    <div className="plugin-directory" data-view={pluginTab} data-settings={settings ? true : undefined}>
    {showOneDrive && <section className="plugin-directory-group">
    {!settings && <header><h2>{pluginTab === 'browse' ? label('저장소', 'Storage') : label('연결된 저장소','Connected storage')}</h2></header>}
    {!catalog && !error && <ContentSkeleton layout="plugins" label={label('연결 목록을 불러오는 중…','Loading connections…')} />}
    {catalog && (pluginTab === 'browse' ? catalog.providers.map(provider => <article key={provider.id} className="plugin-card">
      <OneDriveLogo />
      <div><strong>Microsoft OneDrive</strong><p>{label('클라우드에 파일을 저장하고 기기 간에 동기화하거나 공유합니다.', 'Store, sync, and share files with Microsoft’s cloud storage.')}</p></div>
      <div className="plugin-actions">
        {catalog.connections.length || provider.configured
          ? <PluginBrowseActions name="Microsoft OneDrive" disabled={busy} connectAnother
              onManage={catalog.connections.length ? () => managePlugin('storage', '', oneDriveConnection?.id) : undefined}
              onOpen={oneDriveConnection?.configured ? () => open(oneDriveConnection.id) : undefined}
              onConnect={provider.configured ? () => { setError(''); setOneDriveDialog(provider.id); } : undefined}
              removals={catalog.connections.map((entry) => ({
                id: entry.id, name: connectionName(entry), remove: () => removeConnection(entry.id),
              }))}/>
          : <span className="personal-muted">{label('서버 설정 필요','Server setup required')}</span>}
      </div>
    </article>) : catalog.connections.length ? catalog.connections.filter(entry => !settings || entry.id === settings.id).map(entry =>
      !settings ? <PluginConnectionRow key={entry.id} icon={<OneDriveLogo />}
        name={connectionName(entry)} detail="Microsoft OneDrive" onSettings={() => managePlugin('storage', '', entry.id)}/>
      : <article className="plugin-card plugin-settings-card" key={entry.id}>
      <OneDriveLogo />
      <div><h2>{connectionName(entry)}</h2><p>Microsoft OneDrive</p></div>
      <div className="plugin-actions">
        <button type="button" disabled={busy} onClick={() => open(entry.id)}>
          {entry.configured ? label('드라이브 열기', 'Open drive') : label('폴더 선택','Select folder')}
        </button>
        {disconnect === entry.id ? <>
          <button type="button" data-remove disabled={busy} onClick={() => void run(async () => {
            await removeConnection(entry.id);
            notify({ message: label('OneDrive 연결을 삭제했습니다.', 'OneDrive connection removed.') });
          })}>
            {label('삭제 확인', 'Confirm removal')}
          </button>
          <button type="button" disabled={busy} onClick={() => setDisconnect(undefined)}>{label('취소','Cancel')}</button>
        </> : <button type="button" data-remove disabled={busy} onClick={() => setDisconnect(entry.id)}>
          {label('삭제', 'Remove connection')}
        </button>}
      </div>
      <section className="plugin-settings-section">
        <h3>{label('연결된 폴더', 'Connected folders')}</h3>
        {entry.roots.length ? <ul>{entry.roots.map(folder => <li key={folder.id}><DriveFolderIcon size={16} />{folder.name}</li>)}</ul>
          : <p>{label('연결된 폴더가 없습니다.', 'No folders connected.')}</p>}
      </section>
    </article>) : <PluginDirectoryEmpty message={label('연결된 OneDrive 계정이 없습니다.', 'No OneDrive accounts connected.')}
          action={label('OneDrive 찾아보기', 'Browse OneDrive')} onAction={() => browseConnections('storage', pluginQuery)} />)}
    </section>}
    {showSvn && <PersonalSvn active={workspaceActive} tab={pluginTab} onConnected={showNewConnection} onBrowse={() => browseConnections('version', pluginQuery)}
      onManage={(id)=>managePlugin('version', '', id)} settingsId={settings?.id} onSettingsBack={closeSettings}/>}
    {showMail && <PersonalMail tab={pluginTab} onConnected={showNewConnection} onBrowse={() => browseConnections('mail', pluginQuery)}
      providers={mailProviders}
      onManage={(provider,id)=>managePlugin('mail',provider,id)}
      settingsId={settings?.id} onSettingsBack={closeSettings}/>}
    {!settings && matched.length === 0 && <PluginDirectoryEmpty
      message={label('검색 조건에 맞는 플러그인이 없습니다.', 'No plugins match your filters.')}
      action={label('검색·필터 초기화', 'Clear search and filters')}
      onAction={() => changeFilters({ category: 'all', query: '' })} />}
    </div>
    </>;
    return <PluginDirectoryPage settingsName={settings?.name} onBack={settings ? closeSettings : undefined} onAdd={pluginTab === 'connected' && !settings ? () => browseConnections() : undefined}>{content}</PluginDirectoryPage>;
  }

  if (mode === 'personal' && active) return <PersonalFolder key={active.id} accountId={accountId} connection={active} initialRoot={initialRoot}
    onBack={() => { setSelected(undefined); setPluginTab('connected'); onMode('plugins'); }}
    onChange={updated => setCatalog(current => current && ({
      ...current, connections: current.connections.map(item => item.id === updated.id ? updated : item),
    }))} />;

  const title = mode === 'personal' ? label('개인 저장소','Personal storage') : label('통합 검색','Search across storage');
  return (
    <section className="personal-workspace" aria-labelledby="personal-workspace-title">
      <WorkspaceHero className="personal-heading" scene={mode==='personal'?'personal':'netConnect'}>
        <h1 id="personal-workspace-title">{title}</h1>
        {mode === 'personal' && !active && (
          <button type="button" onClick={() => onMode('plugins')}>
            <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
          </button>
        )}
      </WorkspaceHero>
      {error && <p role="alert">{error}</p>}
      {mode === 'personal' && !error && !catalog && <p role="status">{label('연결 목록을 불러오는 중…','Loading connections…')}</p>}
      {mode === 'personal' && catalog && !active && (
        catalog.connections.length ? <ul className="personal-list">
          {catalog.connections.map((connection) => (
            <li key={connection.id}>
              <span className="personal-provider-icon"><Cloud size={20} aria-hidden /></span>
              <strong className="personal-item-copy">{connectionName(connection)}</strong>
              <button type="button" onClick={() => open(connection.id)}>
                {connection.configured ? label('열기', 'Open') : label('폴더 선택', 'Select folder')}
              </button>
            </li>
          ))}
        </ul> : <p>{label('플러그인에서 연결한 저장소가 여기에 표시됩니다.', 'Storage connected in Plugins appears here.')}</p>
      )}
      {mode === 'storage-search' && <StorageSearch />}
    </section>
  );
}

function PersonalFolder({ accountId, connection, onBack, onChange, initialRoot }: {
  accountId:string; initialRoot?:string; connection: Connection; onBack: () => void; onChange: (connection: Connection) => void;
}) {
  const { label } = useDriveLocale();
  const [folder, setFolder] = useState<string>();
  const [ancestors,setAncestors]=useState<DriveRoot[]>([]);
  const [rootId, setRootId] = useState<string|undefined>(initialRoot);
  const [adding, setAdding] = useState(false);
  const [filter,setFilter]=useState<'all'|'folder'|'file'>('all');
  const [sortKey,setSortKey]=useState<FileSortKey>('name');
  const [descending,setDescending]=useState(false);
  const [sortedRecent,setSortedRecent]=useState(false);
  const [fileChange,setFileChange]=useState<'name'|'move'>();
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
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uploadWarning, setUploadWarning] = useState('');
  const [uploadProgress,setUploadProgress] = useState<number>();
  const [uploadBusy,setUploadBusy] = useState(false);
  const [uploadFailure,setUploadFailure] = useState<(UploadFailure & {destination: {folder:string; root:string; label:string}})|null>(null);
  const uploadLock = useRef(false);
  const notify = useContext(OperationNoticeContext);
  const [revision, setRevision] = useState(0);
  const path = base + '/' + connection.id;
  const roots = connection.roots;
  const root = roots.find(item => item.id === rootId) ?? roots[0];
  const selectedId = root?.id;
  const selecting = adding || !selectedId;
  const permissions = useOneDrivePermissions(path, selectedId);
  // Keep existing uploads available while permission lookup is unavailable; OneDrive still authorizes the upload.
  const canUploadFiles = permissions?.permissions?.canCreateFiles !== false;
  const canChooseItems = !selecting && tab === 'files' && permissions?.permissions?.canTrashFiles === true;
  const recentScope = 'onedrive:' + accountId + ':' + connection.id + ':' + (selectedId ?? '');
  const [recent, setRecent] = useState<ReturnType<typeof recentDocuments>>([]);
  useEffect(() => { setRecent(recentDocuments(recentScope)); }, [recentScope, recentRevision]);
  useEffect(() => {
    try { if (localStorage.getItem('cibo.onedrive.layout') === 'grid') setLayout('grid'); } catch {}
  }, []);
  const [scopeOpen,setScopeOpen]=useState(false);
  const [rootSearch,setRootSearch]=useState(false);
  const [remote,setRemote]=useState<{key:string;entries:Entry[];warning?:string}>();
  const remoteKey=rootSearch && tab==='files' && !selecting && selectedId && query.trim()
    ? new URLSearchParams({connection:connection.id,root:selectedId,q:query.trim()}).toString():'';
  useEffect(()=>{
    if(!remoteKey)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      api(base+'/search?'+remoteKey,{signal:controller.signal}).then(data=>{
        if(!controller.signal.aborted)setRemote({key:remoteKey,entries:data.results,warning:data.failures.map((f:{reason:string})=>f.reason).join(' / ')});
      }).catch(e=>{if(!controller.signal.aborted)setRemote({key:remoteKey,entries:[],warning:e.message})});
    },200);
    return ()=>{clearTimeout(timer);controller.abort()};
  },[remoteKey,revision]);
  const entries = result?.entries ?? [];
  const currentPath = root ? [root.name,...ancestors.map(item=>item.name)] : [];
  const shown = (remoteKey ? (remote?.key===remoteKey?remote.entries:[]) : tab === 'files' || selecting ? entries : recent.map<Entry>(item => ({
    ...item, folder:false, size:item.size??null, mimeType:null, createdAt:item.registered_at??null, modifiedAt:null, preview:item.personalPreview??null,
  }))).filter(item => item.name.normalize('NFC').toLocaleLowerCase().includes(query.trim().normalize('NFC').toLocaleLowerCase()))
    .filter(item=>selecting || filter==='all' || (filter==='folder')===item.folder)
    .sort((a,b)=>{
      if(tab==='recent' && !sortedRecent)return 0;
      if(a.folder!==b.folder)return a.folder?-1:1;
      const delta=sortKey==='size'?(a.size??-1)-(b.size??-1):sortKey==='date'?(a.createdAt??'').localeCompare(b.createdAt??''):
        sortKey==='format'?extension(a).localeCompare(extension(b)) : 0;
      return (descending?-1:1)*(delta || a.name.localeCompare(b.name,'ko',{numeric:true}));
    });
  function extension(item:Entry){return item.folder?'폴더':item.name.split('.').at(-1)?.toUpperCase()??'파일'}
  function sort(key:FileSortKey){setSortedRecent(true);setDescending(key===sortKey?!descending:key==='date'||key==='size');setSortKey(key)}
  const selected=shown.filter(item=>checked.has(item.id));
  function markOpen(entry:Entry){
    if(tab==='files' && selectedId && !entry.folder){
      recordRecentDocument(recentScope,{id:entry.id,name:entry.name,path:remoteKey && root?[root.name]:currentPath,size:entry.size,registered_at:entry.createdAt,personalPreview:entry.preview});
      setRecentRevision(n=>n+1);
    }
  }
  function openItem(entry:Entry,button?:HTMLButtonElement){
    if(entry.folder){changeFolder(entry.id);return}
    if(button)lastRow.current=button;
    markOpen(entry);
    setSelectedFile(entry.id);
    if(entry.preview)setPreviewFile(entry);else setDetailsOpen(true);
  }
  function pick(id:string,on:boolean){
    setChecked(previous=>{const next=new Set(previous);if(on)next.add(id);else next.delete(id);return next});
    setSelectedFile(undefined);
  }
  function eligible(entry:Entry){return !selecting && (!entry.folder || !!entry.trashVersion)}
  function checkbox(entry:Entry){return eligible(entry)?<input type="checkbox" className="catalog-select-file" aria-label={label(entry.name+' 선택','Select '+entry.name)} checked={checked.has(entry.id)} disabled={busy||loading} onChange={e=>pick(entry.id,e.target.checked)}/>:null}
  const selectable=shown.filter(eligible);
  const inspected = shown.find(item => item.id === (selectedFile??(selected.length===1?selected[0].id:undefined)));
  function showFiles(next: 'files'|'recent') {
    setSelectedFile(undefined);
    setFileChange(undefined);setQuery('');setRootSearch(false);setFilter('all');setDetailsOpen(false);setPreviewFile(undefined);
    setChecked(new Set());
    setTrashErrors([]);
    setTab(next);
  }
  function changeFolder(next?: string) {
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
    setSelectedFile(undefined);
    setError('');
    api(path + '/folder?' + query, { signal: controller.signal }).then(setResult).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [folder, path, revision, selecting, selectedId]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  async function upload(file: File, destination: {folder:string; root:string; label:string}) {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setBusy(true);
    setUploadBusy(true);
    setUploadProgress(undefined);
    setUploadFailure(null);
    setUploadWarning('');
    try {
      if (file.size > 16 * 1024 ** 2)
        throw new Error(label('파일당 최대 16 MiB까지 올릴 수 있습니다.', 'Files can be up to 16 MiB.'));
      const query = new URLSearchParams({name:file.name, folder:destination.folder, root:destination.root});
      const uploaded = await uploadFile(path + '/upload?' + query, file, setUploadProgress);
      if (uploaded?.immediatelySearchable === false)
        setUploadWarning(label('파일은 업로드됐지만 검색 반영이 지연될 수 있습니다.', 'The file was uploaded. It may take time to appear in search.'));
      notify({message:label('1개 파일을 업로드했습니다.', 'Uploaded 1 file.')});
      setRevision(n => n + 1);
    } catch (failure) {
      setUploadFailure({file, target:destination.label, destination, message:(failure as Error).message});
    } finally {
      uploadLock.current = false;
      setUploadBusy(false);
      setBusy(false);
    }
  }
  function uploadSelected(files: File[]) {
    if (!result || !selectedId || !canUploadFiles || !files.length || busy || loading || selecting || tab !== 'files') return;
    if (files.length > 1) {
      setError(label('한 번에 파일 하나를 선택하세요.', 'Choose one file at a time.'));
      return;
    }
    void upload(files[0], {folder:result.current.id, root:selectedId, label:['OneDrive', ...currentPath].join(' / ')});
  }
  function openTrash(items=selected) {
    if(!canChooseItems || !items.length || items.some(item=>!item.trashVersion))return;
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
            forgetRecentDocument('onedrive:' + accountId + ':' + connection.id + ':' + connected.id, item.id);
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
        setRecentRevision(n=>n+1);
        const containsFolder = trashTargets.some(item => item.folder && removed.has(item.id));
        notify({message:containsFolder
          ? label(`${removed.size}개 항목을 OneDrive 휴지통으로 이동했습니다.`,`Moved ${removed.size} item(s) to the OneDrive recycle bin.`)
          : label(`${removed.size}개 파일을 OneDrive 휴지통으로 이동했습니다.`,`Moved ${removed.size} file(s) to the OneDrive recycle bin.`)});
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
    if (!selectedId || !result || !folderName.trim() || busy) return;
    setBusy(true);
    setFolderError('');
    try {
      await post(path + '/folders?' + new URLSearchParams({root:selectedId}), {parent:result.current.id,name:folderName.trim()});
      folderDialog.current?.close();
      setChecked(new Set());
      setRevision(n=>n+1);
      notify({message:label('OneDrive에 폴더를 만들었습니다.','Created a folder in OneDrive.')});
    } catch (failure) {
      setFolderError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function itemMenu(entry:Entry){
    if(!selectedId || selecting)return null;
    const edit=tab==='files' && !entry.folder && entry.trashVersion && permissions?.permissions?.canEditFiles;
    function change(mode:'move'|'name'){setChecked(new Set([entry.id]));setFileChange(mode)}
    return <PersonalRowMenu name={entry.name} folder={entry.folder} open={()=>openItem(entry)}
      inspect={()=>{setSelectedFile(entry.id);setDetailsOpen(true)}}
      original={entry.folder?undefined:fileUrl(path,selectedId,entry.id,'open')} download={entry.folder?undefined:fileUrl(path,selectedId,entry.id,'download')}
      rename={edit?()=>change('name'):undefined} move={edit?()=>change('move'):undefined}
      trash={canChooseItems&&entry.trashVersion?()=>openTrash([entry]):undefined}/>;
  }
  const fileDrop = useFileDrop(Boolean(result && selectedId && canUploadFiles && !selecting && !busy && !loading && tab === 'files'), uploadSelected);
  const title = root && !selecting ? 'OneDrive · ' + root.name : label('OneDrive 폴더 선택','Select a OneDrive folder');
  return <DriveConnectionLayout
    connection={!selecting && root ? {id:root.id,name:title,provider:'OneDrive',personal:true} : undefined}
    management={close => root && <details className="personal-connection-management">
        <summary>{label('폴더 연결 관리','Manage folder connections')}</summary>
        <div className="personal-actions">
        <button type="button" disabled={busy} onClick={onBack}>{label('연결 관리로 돌아가기', 'Back to connections')}</button>
        {roots.length > 1 && <label>
          {label('연결된 폴더','Connected folder')}
          <select value={root.id} disabled={busy} onChange={event => { close(); setRootId(event.target.value); changeFolder(); }}>
            {roots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>}
        <button type="button" disabled={busy} onClick={() => { close(); changeFolder(); setAdding(true); }}>
          <Plus size={16} aria-hidden />{label('연결할 폴더 추가','Add existing folder connection')}
        </button>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          onChange(await api(path + '/root?' + new URLSearchParams({root:root.id}), {method:'DELETE'}));
          close();
          setRootId(undefined);
          changeFolder();
        })}>{label('이 폴더 연결 해제','Disconnect this folder')}</button>
        <a href="https://onedrive.live.com/recycle" target="_blank" rel="noreferrer">{label('OneDrive 휴지통 열기','Open OneDrive recycle bin')}</a>
        </div>
      </details>}
    permissions={root && <StoragePermissions
      read={permissions ? permissions.permissions?.canRead ?? null : undefined}
      createFile={permissions ? permissions.permissions?.canCreateFiles ?? null : undefined}
      createFolder={permissions ? permissions.permissions?.canCreateFolders ?? null : undefined}
      edit={permissions ? permissions.permissions?.canEditFiles ?? null : undefined} remove={permissions ? permissions.permissions?.canTrashFiles ?? null : undefined} />}>
    {trigger => <WorkspacePage driveList={!selecting} title={title} scene="personal" dragHandlers={fileDrop.handlers}
      breadcrumb={!selecting && root && <nav className="crumbs" aria-label={label('원본 폴더 경로','Original folder path')}>
        <span><TeamDrivePicker personal roots={roots.map(r=>({id:r.id,folderName:'OneDrive · '+r.name,provider:'OneDrive'}))}
          current={root.id} disabled={busy||loading} choose={id=>{setRootId(id);changeFolder()}}/></span>
        {ancestors.map((i,index)=><span key={i.id}><ChevronRight size={14} aria-hidden/>{index===ancestors.length-1?<span aria-current="page">{i.name}</span>:<button disabled={busy||loading} onClick={()=>changeFolder(i.id)}>{i.name}</button>}</span>)}
      </nav>}
      action={<div className={selecting?'drive-heading-actions':'td-head-tools'}>
        {!selecting && <div className="pd-tabs segmented-control" role="group" aria-label={label('파일 보기','File views')}>
          {(['files','recent'] as const).map(v=><button key={v} aria-pressed={tab===v} onClick={()=>showFiles(v)}>{v==='files'?label('내 파일','My files'):label('최근 열어본 파일','Recently opened')}</button>)}</div>}
        {!selecting && tab==='files' && (canUploadFiles || permissions?.permissions?.canCreateFolders) &&
          <details className="td-create"><summary>＋ {label('만들기 또는 업로드','Create or upload')}</summary><div>
            {permissions?.permissions?.canCreateFolders && <button disabled={busy||loading||!result} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');setFolderName('');setFolderError('');folderDialog.current?.showModal()}}><FolderPlus size={16}/>{label('새 폴더','New folder')}</button>}
            {canUploadFiles && <button disabled={busy||loading||!result} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');picker.current?.click()}}><Plus size={16}/>{label('파일 올리기','Upload file')}</button>}
          </div></details>}
        {trigger}
      </div>}>
      <div className={selecting?"personal-file-tools workspace-action-bar":"tools drive-controls workspace-action-bar"} data-filters-open={scopeOpen}>
        <div className={selecting?undefined:"file-search-controls"}>
        {selecting ? <>
          <button type="button" disabled={busy} onClick={onBack}>
            <ArrowLeft size={16} aria-hidden />{label('연결 관리로 돌아가기','Back to connections')}
          </button>
          {result && <button type="button" className="primary" disabled={busy || loading} onClick={() => void run(async () => {
            const updated = await post(path + '/root', {folder:result.current.id});
            onChange(updated);
            setRootId(result.current.id);
            changeFolder();
            setAdding(false);
          })}>{label('이 폴더 연결','Connect this folder')}</button>}
          {root && <button type="button" disabled={busy} onClick={() => { changeFolder(); setAdding(false); }}>
            {label('취소','Cancel')}
          </button>}
        </> : selected.length ? <div className="personal-bulk-actions" role="group" aria-label="선택한 항목 작업">
        {selected.length===1 && <button disabled={busy} onClick={e=>openItem(selected[0],e.currentTarget)}><Eye size={16}/>{selected[0].folder?'폴더 열기':'미리보기'}</button>}
        {selectedId && selected.every(i=>!i.folder) && <>
          <button disabled={busy} onClick={()=>void navigator.clipboard.writeText(selected.map(i=>new URL(fileUrl(path,selectedId,i.id,'open'),location.origin).href).join('\n')).then(()=>notify({message:'링크를 복사했습니다.'})).catch(()=>setError('링크를 복사할 수 없습니다.'))}>링크 복사</button>
          {selected.length===1?<a href={fileUrl(path,selectedId,selected[0].id,'download')} download={selected[0].name}>다운로드</a>:
            <button disabled={busy} onClick={()=>void run(()=>downloadZip(selected.map(i=>({name:i.name,path:fileUrl(path,selectedId,i.id,'download').slice('/api/'.length)})),'개인 문서.zip'))}>ZIP 다운로드</button>}
        </>}
        {tab==='files' && permissions?.permissions?.canEditFiles && selected.every(i=>!i.folder && i.trashVersion) && <>
          {selected.length===1 && <button disabled={busy} onClick={()=>setFileChange('name')}>이름 변경</button>}
          <button disabled={busy} onClick={()=>setFileChange('move')}>이동</button>
        </>}
        {canChooseItems && selected.every(item=>item.trashVersion) && <>
        <button type="button" disabled={busy || !checked.size} onClick={()=>openTrash()}>
          <Trash2 size={16} aria-hidden />{label(`선택한 ${checked.size}개 삭제`,`Delete ${checked.size} selected`)}
        </button>
        </>}{checked.size > 0 && <button type="button" disabled={busy} onClick={() => setChecked(new Set())}>{label('선택 해제','Clear selection')}</button>}

      </div> : <div className="filters segmented-control" role="group" aria-label="항목 종류">{(['all','folder','file'] as const).map((v,i)=><button key={v} aria-pressed={filter===v} onClick={()=>{setFilter(v);setChecked(new Set());setSelectedFile(undefined)}}>{[label('전체','All'),label('폴더','Folders'),label('파일','Files')][i]}</button>)}</div>}
        {selecting && result?.parentId && <button type="button" disabled={busy || loading}
          onClick={() => changeFolder(result.parentId ?? undefined)}><ArrowLeft size={16} aria-hidden />{label('상위 폴더','Parent folder')}</button>}
        {!selecting && <>
          {!selected.length && <>
            {scopeOpen && tab==='files' && <select className="form-select drive-search-scope" aria-label="파일 검색 범위" value={rootSearch?'root':'folder'} onChange={e=>{setRootSearch(e.target.value==='root');setChecked(new Set())}}>
              <option value="folder">현재 폴더</option><option value="root">연결된 폴더 전체</option></select>}
            <input className="plain-search-input" type="search" aria-label={label('파일 이름 검색','Search filenames')} placeholder={label('파일명 검색','Search filenames')}
              value={query} onChange={event=>{setQuery(event.target.value);setChecked(new Set())}}/>
            {tab==='files' && <button className="drive-filter-toggle" aria-expanded={scopeOpen} onClick={()=>setScopeOpen(v=>!v)}><SlidersHorizontal size={16}/>{label('검색 범위','Search scope')}{rootSearch && <span className="drive-filter-count">1</span>}</button>}
          </>}
        </>}</div>
        {!selecting && <div className="display">
          <button aria-label="목록 새로고침" title="목록 새로고침" disabled={busy||loading} onClick={()=>{setChecked(new Set());setRevision(n=>n+1)}}><RefreshCw size={16}/></button>
          <div className="drive-sort-fields"><select className="form-select" aria-label="정렬 기준" value={sortKey} onChange={e=>sort(e.target.value as FileSortKey)}>
            <option value="name">이름순</option><option value="date">등록일순</option><option value="size">크기순</option><option value="format">형식순</option>
          </select><button aria-label="정렬 방향 전환" title="정렬 방향 전환" onClick={()=>{setSortedRecent(true);setDescending(!descending)}}>{descending?<ArrowUpZA size={16}/>:<ArrowDownAZ size={16}/>}</button></div>
          <FileLayoutSwitch className="switch personal-layout-switch" layout={layout} onChange={next => {
            setLayout(next);
            try { localStorage.setItem('cibo.onedrive.layout', next); } catch {}
          }} />
          <button className="td-details-toggle" aria-expanded={detailsOpen} onClick={()=>setDetailsOpen(!detailsOpen)}><PanelRight size={16}/>{label('세부 정보','Details')}</button>
          {tab === 'files' && result && canUploadFiles && <>
            {uploadBusy && <UploadProgressButton state="pending" disabled onClick={()=>{}}/>}
            <input type="file" hidden ref={picker} aria-label={label('파일 업로드','Upload file')} disabled={busy || loading}
              onChange={event => {
                uploadSelected(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }} />
          </>}
        </div>}
      </div>
      {trashErrors.length > 0 && <div role="alert">
        <p>{label('일부 항목을 휴지통으로 옮기지 못했습니다.','Some items could not be moved to the recycle bin.')}</p>
        <ul>{trashErrors.map(message=><li key={message}>{message}</li>)}</ul>
      </div>}
      {fileDrop.active && <FileDropNotice>{label('이 폴더에 파일 놓기','Drop a file in this folder')}</FileDropNotice>}
      {selecting && <p className="personal-muted">{label('이 폴더와 하위 항목을 Cibo Drive에서 사용할 수 있습니다.', 'Cibo Drive can access this folder and its descendants.')}</p>}
      {error && <p role="alert">{error}</p>}
      {remoteKey && (remote?.key!==remoteKey?<p role="status">OneDrive 검색 중…</p>:remote.warning && <p role="alert">{remote.warning}</p>)}
      {uploadWarning && <p role="status">{uploadWarning}</p>}
      {loading && <ContentSkeleton layout={layout} label={label('폴더를 불러오는 중…', 'Loading folder…')}/>}
      <UploadFeedback failure={uploadFailure} progress={uploadProgress} busy={uploadBusy}
        retry={()=>{if(uploadFailure) void upload(uploadFailure.file, uploadFailure.destination);}}
        dismiss={()=>setUploadFailure(null)} />
      {busy && !uploadBusy && <p role="status">{label('OneDrive 요청을 처리하는 중…', 'Working with OneDrive…')}</p>}
      {fileChange && root && selected.length>0 && <PersonalFileChange mode={fileChange} items={selected} path={path} root={{...root,folder:true}}
        close={()=>setFileChange(undefined)} changed={(ids,message)=>{setChecked(prev=>new Set([...prev].filter(id=>!ids.includes(id))));setRevision(n=>n+1);ids.forEach(id=>forgetRecentDocument(recentScope,id));setRecentRevision(n=>n+1);notify({message:message??ids.length+'개 파일을 변경했습니다.'})}}/>}
      {previewFile?.preview && selectedId && <PersonalDocumentPreview key={selectedId+previewFile.id} type={previewFile.preview} name={previewFile.name} url={fileUrl(path,selectedId,previewFile.id,'preview')} original={fileUrl(path,selectedId,previewFile.id,'open')} toggleInfo={()=>setDetailsOpen(!detailsOpen)}
        information={detailsOpen?<PersonalFileDetails thumbnailOnly entry={previewFile} root={selectedId} path={path} location={(remoteKey && root?[root.name]:currentPath).join(' / ')} onClose={()=>setDetailsOpen(false)}/>:undefined}
        media={previewFile.preview!=='docx' && <PreviewMedia src={fileUrl(path,selectedId,previewFile.id,'preview')} alt={previewFile.name} pdf={previewFile.preview==='pdf'}/>} close={()=>{setPreviewFile(undefined);lastRow.current?.focus()}}/>}
      {(result || tab === 'recent') && <div className="personal-split" data-preview={detailsOpen}>
        <div className="personal-file-list" data-layout={selecting ? 'list' : layout} aria-busy={loading}>
          {!selecting && selectedId && layout==='list' && shown.length>0 ? <FileTable team writable={false} sortKey={sortKey} descending={descending} sort={sort}
            rows={shown.map(item=>({...item,registered_at:item.createdAt}))} thumbnailSrc={item=>item.folder?undefined:fileUrl(path,selectedId,item.id,'thumbnail')}
            rowProps={item=>({'data-catalog-selected':checked.has(item.id)||undefined} as React.HTMLAttributes<HTMLElement>)}
            selection={item=>checkbox(item)} selectAll={<input type="checkbox" aria-label="모두 선택" checked={!!selectable.length && selected.length===selectable.length}
              ref={el=>{if(el)el.indeterminate=selected.length>0&&selected.length<selectable.length}} onChange={e=>{setSelectedFile(undefined);setChecked(new Set(e.target.checked?selectable.map(i=>i.id):[]))}}/>}
            open={(item,body)=><button aria-label={item.name} onClick={e=>openItem(item,e.currentTarget)}>{body}</button>}
            actions={itemMenu}/>
          : !selecting && selectedId && layout==='grid' ? <ul className="items grid">
            {shown.map(entry => <li key={entry.id} className="file-grid-card" data-picked={checked.has(entry.id) || undefined}>
              {eligible(entry) && <label className="td-tile-pick">{checkbox(entry)}</label>}
              <button type="button" aria-label={entry.name} title={entry.name} disabled={busy || loading}
                onClick={event=>openItem(entry,event.currentTarget)}>
                <span className={entry.folder?'file-icon folder':'file-icon doc'}>
                  {entry.folder ? <span className="cover-glyph"><DriveFolderIcon size={74} /></span>
                    : <span className="personal-provider-icon personal-thumb"><DocumentArt name={entry.name} src={fileUrl(path,selectedId,entry.id,'thumbnail',true)}/></span>}
                </span>
                <strong className="filename">{entry.name}</strong>
                <span className="kind">{entry.folder ? label('폴더','Folder') : [entry.name.split('.').at(-1)?.toUpperCase(),entry.size!=null && fileSize(entry.size)].filter(Boolean).join(' · ')}</span>
              </button>
              <footer className="file-grid-footer">
                <span>{entry.createdAt ? label('등록 ','Added ')+new Date(entry.createdAt).toLocaleDateString(label('ko-KR','en-US')) : '—'}</span>
                {itemMenu(entry)}
              </footer>
            </li>)}
          </ul> : shown.map(entry => <div key={entry.id} className="personal-file-select-row">
            <button type="button" className="personal-file-row" data-folder={entry.folder} title={entry.name}
              disabled={busy || loading} onClick={event=>openItem(entry,event.currentTarget)}>
              <span className="personal-card-title"><DriveFolderIcon size={20} /><strong>{entry.name}</strong></span>
              <small aria-hidden="true">{label('폴더','Folder')}</small>
            </button>
          </div>)}{!shown.length && !loading && (!remoteKey || remote?.key===remoteKey) && <p>{query ? label('불러온 항목에서 일치하는 파일이 없습니다.','No matches in the loaded items.')
            : tab === 'recent' ? label('최근 열어본 파일이 없습니다.','No recently opened files.')
            : label('이 폴더가 비어 있습니다.','This folder is empty.')}</p>}
        </div>
        {!previewFile && detailsOpen && inspected && !inspected.folder && selectedId && <PersonalFileDetails key={selectedId + inspected.id} entry={inspected} path={path} root={selectedId}
          location={tab === 'recent' ? recent.find(item => item.id === inspected.id)?.path.join(' / ') : (remoteKey && root?[root.name]:currentPath).join(' / ')}
          onClose={() => { setDetailsOpen(false);setSelectedFile(undefined); lastRow.current?.focus(); }} />}
        {detailsOpen && (!inspected || inspected.folder) && <PreviewDetailsPanel onClose={()=>setDetailsOpen(false)}>
          <h3>{inspected?.name || (selected.length?selected.length+'개 선택됨':'항목을 선택하세요.')}</h3>{inspected?.folder && <p>{currentPath.join(' / ')}</p>}
        </PreviewDetailsPanel>}
      </div>}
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
        <h2 id="onedrive-bulk-trash-title">{label('선택한 항목을 OneDrive 휴지통으로 이동할까요?','Move the selected items to the OneDrive recycle bin?')}</h2>
        {trashTargets.some(item => item.folder) && <p>{label('선택한 폴더의 하위 항목도 함께 이동합니다.', 'Contents of selected folders will also be moved.')}</p>}
        <ul className="personal-trash-targets">{trashTargets.map(item => <li key={item.id}>{item.name}</li>)}</ul>
        <footer>
          <button type="button" autoFocus disabled={busy} onClick={() => trashDialog.current?.close()}>{label('취소','Cancel')}</button>
          <button type="button" disabled={busy || !trashTargets.length} onClick={()=>void moveSelectedToTrash()}>{busy
            ? label('이동 중…','Moving…') : label('휴지통으로 이동','Move to recycle bin')}</button>
        </footer>
      </dialog>
    </WorkspacePage>}
  </DriveConnectionLayout>;
}

type OneDrivePermissions = {canRead:boolean;canCreateFiles:boolean;canCreateFolders:boolean;canTrashFiles:boolean;canEditFiles:boolean};

function permissionUrl(path: string, root: string, item?: string, operation = 'permissions') {
  return path + '/' + operation + '?' + new URLSearchParams({root,...(item ? {item} : {})});
}

function useOneDrivePermissions(path: string, root?: string) {
  const url = root ? permissionUrl(path,root) : undefined;
  const [status, setStatus] = useState<{url:string; permissions?:OneDrivePermissions}>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api(url, {signal:controller.signal}).then((permissions:OneDrivePermissions) => {
      if (!controller.signal.aborted) setStatus({url,permissions});
    }).catch(() => {
      if (!controller.signal.aborted) setStatus({url});
    });
    return () => controller.abort();
  }, [url]);
  return status?.url === url ? status : undefined;
}

function fileUrl(path: string, root: string, item: string, operation: 'open' | 'thumbnail' | 'preview' | 'download', medium = false) {
  const query = new URLSearchParams({ root, item });
  if (medium) query.set('size', 'medium');
  return '/api/' + path + '/' + operation + '?' + query;
}

function PreviewDetailsPanel({onClose, children,title}: {title?:string;onClose: () => void; children: ReactNode}) {
  const {label} = useDriveLocale();
  const [closing, setClosing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function close() {
    if (timer.current !== undefined) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose();
      return;
    }
    setClosing(true);
    timer.current = setTimeout(onClose, 160);
  }
  return <aside className="personal-file-details" aria-label={label('파일 정보','File details')}
    data-closing={closing || undefined} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
    }}>
    <header>
      <h2>{title ?? label('파일 정보','File details')}</h2>
      <button type="button" disabled={closing} onClick={close} aria-label={label('파일 정보 닫기','Close file details')}>
        <X size={18} aria-hidden />
      </button>
    </header>
    {children}
  </aside>;
}

function PreviewMedia({src, alt, pdf = false, fallback}: {src:string;alt:string;pdf?:boolean;fallback?:string}) {
  const {label} = useDriveLocale();
  const [status, setStatus] = useState<'loading'|'ready'|'failed'>('loading');
  if (status === 'failed' && fallback)
    return <PreviewMedia key={fallback} src={fallback} alt={alt} />;
  return <div className="personal-file-preview" data-preview-state={status}>
    {status === 'loading' && <LoadingStatus preview>{label('미리보기를 불러오는 중…','Loading preview…')}</LoadingStatus>}
    {status === 'failed' ? <DocumentIcon name={alt}/> : pdf
      ? <iframe title={label('PDF 미리보기','PDF preview')} src={src} onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />
      : <img src={src} alt={alt} decoding="async" onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />}
  </div>;
}

function PersonalFileDetails({ thumbnailOnly=false, entry, path, root, onClose, location }: {
  thumbnailOnly?:boolean; entry: Pick<Entry, 'id'|'name'|'preview'> & Partial<Pick<Entry, 'size'|'mimeType'|'createdAt'|'modifiedAt'>>;
  path: string; root: string; onClose: () => void; location?: string;
}) {
  const { label } = useDriveLocale();
  const preview = fileUrl(path, root, entry.id, 'preview');
  const thumbnail = fileUrl(path, root, entry.id, 'thumbnail', true);
  const date = (value: string) => new Date(value).toLocaleString(label('ko-KR', 'en-US'));
  const fileType = entry.name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? entry.mimeType;
  return (
    <PreviewDetailsPanel title={entry.name} onClose={onClose}>
      <PreviewMedia key={preview} src={!thumbnailOnly && (entry.preview==='pdf' || entry.preview==='image') ? preview : thumbnail} alt={entry.name}
        pdf={!thumbnailOnly && entry.preview === 'pdf'} fallback={!thumbnailOnly && entry.preview === 'image' ? thumbnail : undefined} />
      <dl>
        {fileType && <><dt>{label('형식', 'Type')}</dt><dd>{fileType}</dd></>}
        {entry.size != null && <><dt>{label('크기', 'Size')}</dt><dd>{fileSize(entry.size)}</dd></>}
        {location && <><dt>{label('위치','Location')}</dt><dd>{location}</dd></>}
        {entry.createdAt && <><dt>{label('생성일', 'Created')}</dt><dd>{date(entry.createdAt)}</dd></>}
        {entry.modifiedAt && <><dt>{label('수정일', 'Modified')}</dt><dd>{date(entry.modifiedAt)}</dd></>}
      </dl>
      <a className="personal-item-link" href={fileUrl(path, root, entry.id, 'open')} target="_blank" rel="noreferrer">
        {label('OneDrive에서 원문 열기', 'Open original in OneDrive')}<ArrowUpRight size={14} aria-hidden />
      </a>
    </PreviewDetailsPanel>
  );
}

function searchHitKey(hit: SearchHit) {
  return JSON.stringify([hit.href.split('?')[0], hit.id]);
}

function searchLocation(hit: SearchHit) {
  return [hit.source, ...hit.location.filter(part => part !== hit.source && 'OneDrive · ' + part !== hit.source)].join(' / ');
}

function SearchFileDetails({hit, onClose}: {hit: SearchHit; onClose: () => void}) {
  const {label} = useDriveLocale();
  const extension = hit.name.split('.').pop()?.toLowerCase();
  const [hrefPath, query] = hit.href.split('?');
  const personal = /^\/api\/(personal-drives\/[a-z0-9-]+)\/open$/i.exec(hrefPath);
  if (personal) {
    const params = new URLSearchParams(query);
    const root = params.get('root');
    if (root && params.get('item') === hit.id) {
      // Search hits lack the size and MIME metadata needed to enable the inline PDF viewer.
      const preview = /\.(avif|bmp|gif|heic|heif|jpe?g|png|webp)$/i.test(hit.name) ? 'image' : null;
      return <PersonalFileDetails entry={{id:hit.id,name:hit.name,preview}}
        path={personal[1]} root={root} location={searchLocation(hit)} onClose={onClose} />;
    }
  }

  const original = '/api/files/' + encodeURIComponent(hit.id);
  const reader = extension === 'pdf' || extension === 'epub' || extension === 'md';
  const viewer = reader ? '/?' + new URLSearchParams({read:'1',file:hit.id}) : filePreviewUrl(hit.id);
  return <PreviewDetailsPanel onClose={onClose}>
    <PreviewMedia key={original} src={original + (extension === 'pdf' ? '/preview' : '/thumbnail')} alt={hit.name} pdf={extension === 'pdf'} />
    <h3>{hit.name}</h3>
    <FileInformation file={hit} />
    <div className="search-file-actions">
      <a className="personal-item-link" href={viewer} target="_blank" rel="noreferrer">
        {reader ? label('전용 뷰어에서 열기','Open document viewer') : label('미리보기 열기','Open preview')}
        <ArrowUpRight size={14} aria-hidden />
      </a>
      <a className="personal-item-link" href={original}>{label('원본 다운로드','Download original')}</a>
    </div>
  </PreviewDetailsPanel>;
}

async function* storageSearchProgress(response: Response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    yield { ...await response.json() as SearchResult, done: true };
    return;
  }
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += value;
      let end: number;
      while ((end = pending.indexOf('\n\n')) !== -1) {
        const message = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (message.startsWith('data: '))
          yield JSON.parse(message.slice(6)) as SearchResult & { done: boolean };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function StorageSearch() {
  const { label } = useDriveLocale();
  const [question, setQuestion] = useState('');
  const [result, setResult] = useState<SearchResult>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const selection = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const selected = result?.results.find(hit => searchHitKey(hit) === selectedKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const searching = useRef<AbortController | null>(null);
  const lastSubmitted = useRef('');
  useEffect(() => () => searching.current?.abort(), []);
  useEffect(() => {
    if (selectedKey && matchMedia('(max-width: 850px)').matches)
      details.current?.scrollIntoView({block:'nearest'});
  }, [selectedKey]);
  async function submit(event?: FormEvent, retry = false) {
    event?.preventDefault();
    const text = retry ? lastSubmitted.current : question.trim();
    if (!text || searching.current) return;
    lastSubmitted.current = text;
    const controller = new AbortController();
    searching.current = controller;
    setBusy(true);
    setError('');
    if (!retry) {
      setSelectedKey(undefined);
      setResult(undefined);
    }
    try {
      const query = new URLSearchParams({ q: text, stream: '1' });
      const response = await apiResponse(base + '/search?' + query, { signal: controller.signal });
      for await (const update of storageSearchProgress(response)) {
        if (controller.signal.aborted) return;
        if (update.done) {
          setResult(update);
          return;
        }
        setResult(previous => ({
          results: [...new Map([...(previous?.results ?? []), ...update.results].map(hit=>[searchHitKey(hit),hit])).values()],
          failures: update.failures,
        }));
      }
      if (!controller.signal.aborted) setError(label('검색 응답이 중단됐습니다.', 'The search response was interrupted.'));
    } catch (failure) {
      if (!controller.signal.aborted) setError((failure as Error).message);
    } finally {
      searching.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <form className="personal-search" onSubmit={submit}>
        <label className="icon-search-field">
          <Search size={17} aria-hidden />
          <input aria-label={label('통합 검색어', 'Search across storage')} placeholder={label('팀 저장소와 개인 드라이브 검색', 'Search team and personal drives')}
            value={question} maxLength={200} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy || !question.trim()}>{label('검색', 'Search')}</button>
      </form>
      {busy && <p role="status">{result?.results.some(hit=>!hit.href.startsWith('/api/personal-drives/')) &&
        !result.results.some(hit=>hit.href.startsWith('/api/personal-drives/'))
        ? label('팀 문서 결과 표시됨 · 개인 드라이브 확인 중', 'Team results shown · checking personal drives')
        : label('저장소를 검색하는 중…', 'Searching storage…')}</p>}
      {error && <p role="alert">{error}</p>}
      {(error || !!result?.failures.length) && !busy && <button type="button" onClick={()=>void submit(undefined,true)}>{label('다시 시도','Try again')}</button>}
      {result?.failures.map(({ source, reason }, index) => <p key={source + index} role="status">{source} · {reason}</p>)}
      {result && !busy && !result.results.length && <p>{label('검색 결과가 없습니다.', 'No results.')}</p>}
      {result && <div className={'personal-file-layout search-file-layout' + (selected ? ' with-details' : '')}>
        <div className="search-file-results">
        {([false,true] as const).map(personal=>{
          const hits = result.results.filter(hit=>hit.href.startsWith('/api/personal-drives/')===personal);
          if (!hits.length) return null;
          return <section key={String(personal)}>
            <h2>{personal ? 'OneDrive' : label('팀 드라이브','Team drives')}</h2>
            <ul className="personal-list">{hits.map(hit=><li key={searchHitKey(hit)} className={selectedKey === searchHitKey(hit) ? 'personal-file-selected' : undefined}>
              <span className="personal-provider-icon"><DocumentIcon name={hit.name}/></span>
              <div className="personal-item-copy">
                <button className="personal-item-link" type="button" aria-pressed={selectedKey === searchHitKey(hit)}
                  onClick={event => { selection.current = event.currentTarget; setSelectedKey(searchHitKey(hit)); }}>{hit.name}</button>
                <small>{searchLocation(hit)}</small>
              </div>
            </li>)}</ul>
          </section>;
        })}
        </div>
        {selected && <div ref={details} className="search-file-detail-slot"><SearchFileDetails key={selected.href} hit={selected} onClose={() => {
          setSelectedKey(undefined);
          selection.current?.focus();
        }} /></div>}
      </div>}
    </>
  );
}
