import {useListLayout} from './list-controls';
import {FileLayoutSwitch} from './workspace-buttons';
import {DetailNavigation, usePage} from './list-controls';
import {Dropdown} from './ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from './drive-language';
import {MyboxConnect,MyboxPermissions,MyboxIcon} from './mybox';
import {PersonalGitLab} from './personal-gitlab';
import {DriveLabelScope,LabelButton,FolderLabelMenu,LabelDetails,LabelMarks,CurrentLabels} from './drive-labels';
import {GoogleReviewSettings} from './google-review-access';
import {folderCache} from './personal-folder-cache';
import {GoogleSvnBar,useGoogleSvn,type GoogleBinding} from './google-svn';
import {DriveDisplay,DriveSearch,DriveTypes} from './drive-header';
import { PersonalMail } from './personal-mail';
import { DriveFolderIcon } from './drive-folder-icon';
import { PluginBrowseActions, PluginConnectDialog, PluginConnectionProgress, PluginConnectionRow, PluginDirectoryEmpty, PluginDirectoryPage, PluginDirectoryToolbar, directoryProviders, type PluginCategory, type PluginView } from './plugin-directory';
import { PersonalSvn } from './personal-svn';
import {TeamDrivePicker} from './team-drive-picker';
import {downloadZip} from './download-zip';
import { DocumentArt, DocumentIcon } from './document-art';
import { ArrowLeft, ArrowUpRight, ChevronRight, Cloud, FolderPlus, Plus, Search, Eye, Trash2, X } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, apiResponse, filePreviewUrl, post, uploadFile } from './drive-api';
import {PersonalRowMenu} from './personal-row-menu';
import {PersonalFileChange} from './personal-file-change';
import {PersonalDocumentPreview} from './personal-document-preview';
import {FileTable,type FileSortKey,fileSize,fileType} from './file-table';
import {uploadBatch, type UploadStep} from './upload-batch';
import { UploadFeedback, type UploadFailure } from './upload-feedback';
import { OperationNoticeContext } from './operation-toast';
import {WorkspaceHero} from './workspace-hero';
import { ContentSkeleton } from './content-skeleton';
import { LoadingStatus } from './loading-status';
import { FileInformation } from './file-information';
import { WorkspacePage } from '../design-preview/workspace-page';
import {GoogleDriveLogo} from './google-drive-logo';
import {FolderLinks,FolderLinkDialog,connectionPath} from './personal-folder-links';
import { OneDriveLogo } from '../design-preview/onedrive-logo';
import { FileDropNotice, useFileDrop } from '../design-preview/file-drop';
import { UploadProgressButton } from './upload-progress-button';
import { forgetRecentDocument, recentDocuments, recordRecentDocument } from './recent-documents';
import { DriveConnectionLayout } from '../design-preview/location-browser';
import { StoragePermissions } from './storage-permissions';

export type PersonalWorkspace = 'plugins' | 'personal' | 'storage-search';
type DriveRoot = { id: string; name: string };
export type DriveAuth = {state:'ok'|'expiring'|'reauth_required';expiresAt:string|null};
export type Connection = { writeAccess?:boolean; auth?:DriveAuth; id: string; provider: 'onedrive'|'google'|'mybox'; revision?:number; grants?:{root:string;create:boolean;readOriginal:boolean}[]; configured: boolean; rootName: string | null; roots: DriveRoot[] };
type Catalog = { providers: { id: string; configured: boolean }[]; connections: Connection[] };
type Entry = {
  labelIds?:string[];
  id: string; name: string; folder: boolean; size: number | null;
  canRename?:boolean; canTrash?:boolean; svnLinked?:boolean; available?:boolean; trashVersion?: string | null;
  mimeType: string | null; createdAt: string | null; modifiedAt: string | null; preview: 'docx' | 'image' | 'pdf' | 'text' | null;
};
type FolderPage = { appFileEdit?:boolean; canAddChildren?:boolean; syncWritable?:boolean; svnBlocked?:boolean; svn?:GoogleBinding|null; current: Entry; parentId: string | null; entries: Entry[]; cursor: string | null };
type SearchHit = { id: string; name: string; location: string[]; href: string; source: string };
type SearchResult = {
  results: SearchHit[];
  failures: { source: string; reason: string }[];
};
const base = 'personal-drives';
const providerName=(id:string)=>id==='mybox'?'NAVER MYBOX':id==='google'?'Google Drive':'Microsoft OneDrive';
const providerIcon=(id:string)=>id==='mybox'?<MyboxIcon/>:id==='google'?<GoogleDriveLogo/>:<OneDriveLogo/>;
const connectionName=(entry:Connection)=>(entry.provider==='mybox'?'MYBOX':entry.provider==='google'?'Google Drive':'OneDrive')+(entry.rootName?' · '+entry.rootName:'');

export type Handoff={provider:typeof directoryProviders[number]['id'];action:'connect'|'manage'|'disconnect';account:string};
export function PersonalDriveWorkspace({ handoff, mode, active: workspaceActive, accountId, initialConnected, initialCategory, onMode, notice, googleNotice, initialConnection, initialRoot, initialSettingsId, onConnections }: {
  handoff?:Handoff;initialConnected?:boolean;initialCategory?:PluginCategory;
  mode: PersonalWorkspace;
  active: boolean;
  accountId:string;
  initialConnection?:string;initialRoot?:string;initialSettingsId?:string;
  onMode: (mode: PersonalWorkspace) => void;
  onConnections: (connections: Connection[]) => void;
  googleNotice?:boolean;
  notice: 'connected' | 'connected-write' | 'renewed' | 'denied' | 'failed' | null;
}) {
  const { label } = useDriveLocale();
  const notify = useContext(OperationNoticeContext);
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<string|undefined>(initialConnection);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pluginLayout=useListLayout('cibo.plugins.layout','grid');
  const [flow,setFlow]=useState(handoff);
  const [pluginTab, setPluginTab] = useState<PluginView>(initialConnected||(handoff && handoff.action!=='connect')||notice?.startsWith('connected') ? 'connected' : 'browse');
  const [syncOnConnect,setSyncOnConnect]=useState(false);
  const [replacing,setReplacing]=useState<Connection>();
  const [legacyRenewal,setLegacyRenewal]=useState<Connection>();
  const [driveDialog, setDriveDialog] = useState<string>();
  const [disconnect, setDisconnect] = useState<string>();
  const [pluginFilters, setPluginFilters] = useState<Record<PluginView, { query: string; category: PluginCategory }>>({
    browse: { query: '', category: initialCategory ?? 'all' },
    connected: { query: '', category: initialConnected ? initialCategory ?? 'all' : 'all' },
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
    setPluginFilters((current) => ({ ...current, connected: { query: '', category: initialConnected ? initialCategory ?? 'all' : 'all' } }));
    viewPlugins('connected');
  }
  const matched = directoryProviders.filter((item) => (!flow || flow.provider===item.id) &&
    (pluginCategory === 'all' || item.category === pluginCategory) &&
    pluginQuery.toLowerCase().trim().split(/\s+/).every((word) => item.terms.toLowerCase().includes(word)));
  const showStorage = settings ? settings.category === 'storage' : matched.some(item=>item.category==='storage');
  const storageProviders=catalog?.providers.filter(p=>matched.some(m=>m.id===p.id))??[];
  const storageConnections=catalog?.connections.filter(c=>settings?c.id===settings.id:storageProviders.some(p=>p.id===c.provider))??[];
  const showGitLab=settings?settings.category==='version'&&settings.name==='GitLab':matched.some(item=>item.id==='gitlab');
  const showSvn = settings ? settings.category === 'version'&&settings.name!=='GitLab' : matched.some((item) => item.id === 'svn');
  const mailProviders = (settings?.category === 'mail' ? directoryProviders : matched)
    .flatMap(({ id }) => id === 'naver' || id === 'bizbee' ? [id] : []);
  const showMail = settings ? settings.category === 'mail' : mailProviders.length > 0;
  function managePlugin(category: Exclude<PluginCategory, 'all'>, query = '', id?: string) {
    const name = category === 'storage' ? providerName(catalog?.connections.find(c=>c.id===id)?.provider??'onedrive')
      : category === 'version' ? (query==='gitlab'?'GitLab':'Apache Subversion (SVN)')
        : query === 'naver' ? label('네이버 메일', 'NAVER Mail') : label('비즈비 메일', 'Bizbee Mail');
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
    api(base, { signal: controller.signal }).then((data:Catalog)=>{
      if(controller.signal.aborted)return;
      setCatalog(data);
      if(handoff?.action==='connect' && data.providers.some(p=>p.id===handoff.provider && p.configured) &&
        !data.connections.some(c=>c.provider===handoff.provider))setDriveDialog(handoff.provider);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, []);
  useEffect(() => { if (catalog) onConnections(catalog.connections); }, [catalog, onConnections]);
  const openedSettings=useRef<string|undefined>(undefined);
  useEffect(()=>{
    if(!initialSettingsId||openedSettings.current===initialSettingsId)return;
    const entry=catalog?.connections.find(c=>c.id===initialSettingsId);
    if(!entry)return;
    openedSettings.current=initialSettingsId;setPluginTab('connected');setSettings({category:'storage',id:entry.id,name:providerName(entry.provider)});
  },[catalog,initialSettingsId]);
  const [requestedRoot,requestRoot]=useState<string>();
  const updateConnection=(updated:Connection)=>setCatalog(current=>current&&({...current,connections:current.connections.map(item=>item.id===updated.id?updated:item)}));
  const open = (id: string,rootId?:string) => {
    requestRoot(rootId);
    setDisconnect(undefined);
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
  function connectDrive(providerId: string,renewDrive?:string,confirmLinkedFolders=false) {
    void run(async () => {
      const result = await post(base + '/start', {provider:providerId,...(renewDrive?{renewDrive,confirmLinkedFolders}:syncOnConnect?{write:true}:{})});
      if(result.requiresConfirmation){const entry=catalog?.connections.find(c=>c.id===renewDrive);if(!entry)throw new Error(label('연결을 확인하세요.','Check the connection.'));setLegacyRenewal(entry);return;}
      window.location.assign(result.url);
    });
  }
  async function removeConnection(id: string) {
    await api(base + '/' + id, { method: 'DELETE' });
    setCatalog((current) => current && { ...current, connections: current.connections.filter((entry) => entry.id !== id) });
    if (selected === id) setSelected(undefined);
    setDisconnect(undefined);
    if (settings?.id === id) closeSettings();
  }

  const active = catalog?.connections.find((item) => item.id === selected);
  if (mode === 'plugins') {
    const content = <>
    {flow && <section className="connection-steps" aria-live="polite">
      <div><small>ChatGPT · Cibo Drive</small>
      <h2>{{naver:label('네이버 메일','NAVER Mail'),bizbee:label('비즈비 메일','Bizbee Mail'),google:'Google Drive',onedrive:'OneDrive',mybox:'NAVER MYBOX',gitlab:'GitLab',svn:'SVN'}[flow.provider]} · {flow.action==='disconnect'?label('연결 해제','Disconnect'):pluginTab==='browse'?label('계정 연결','Connect'):label('권한 관리','Permissions')}</h2>
      <p>{flow.action==='disconnect'?label('해제할 계정을 확인하고 설정에서 해제를 선택하세요. 마지막 확인 전까지 연결은 유지됩니다.','Choose the account and confirm disconnection in its settings.'):
      pluginTab==='browse'?label('아래에서 연결을 시작하세요. 비밀번호와 인증 코드는 채팅에 입력하지 마세요.','Start below. Keep passwords and codes out of chat.'):
      label('사용할 계정의 설정에서 필요한 권한만 허용하세요. 완료하면 ChatGPT로 돌아가 연결 상태를 물어보세요.','Enable only the permissions you need. Return to ChatGPT to check your connection.')}</p></div>
      <button type="button" onClick={()=>{setFlow(undefined);closeSettings();browseConnections()}}>{label('모든 서비스','All services')}</button>
    </section>}
    {!flow && !settings && <p className="plugin-start-help">{label('연결할 서비스를 선택하세요. Google Drive와 OneDrive는 서비스 계정으로 로그인하고, MYBOX·GitLab 등은 해당 서비스에서 발급한 연결 정보를 입력합니다. 연결 후 사용할 폴더 또는 프로젝트와 AI 에이전트 접근 권한을 설정하세요.','Choose a service. Sign in for Google Drive and OneDrive; enter credentials issued by MYBOX, GitLab or other providers. After connecting, select folders or projects and configure AI access.')}</p>}
    {!flow && !settings && <PluginDirectoryToolbar layoutSwitch={<FileLayoutSwitch {...pluginLayout} className="plugin-layout-switch"/>} view={pluginTab} category={pluginCategory} query={pluginQuery}
      onView={viewPlugins} onCategory={(category) => changeFilters({ category })} onQuery={(query) => changeFilters({ query })}/>}
    {(!settings||notice==='renewed'||notice==='failed'||notice==='denied') && notice && <p role={(notice.startsWith('connected')||notice==='renewed') ? 'status' : 'alert'}>
      {initialSettingsId&&(notice==='failed'||notice==='denied')?label('인증 갱신이 완료되지 않았습니다. 기존 설정은 유지됩니다. 같은 서비스 계정으로 다시 인증해 주세요.','Authentication renewal was not completed. Existing settings were kept. Sign in again with the same provider account.'):notice==='renewed'?label('인증을 갱신했습니다. 기존 폴더와 권한 설정을 유지했습니다.','Authentication renewed. Existing folders and permissions were kept.'):notice==='connected-write'&&!googleNotice?label('OneDrive 쓰기 권한을 추가했습니다. 기존 폴더는 그대로 유지됩니다.','OneDrive write access added. Your linked folders are unchanged.'):notice==='connected-write'?label('Google Drive 쓰기 권한을 연결했습니다. 기존 폴더에서 다시 비교하고 작업을 선택하세요.','Google Drive write access granted. Review and select the changes in your existing folder.'):googleNotice?(notice==='connected'?label('Google Drive가 연결됐습니다. 사용할 폴더를 선택하세요.','Google Drive is connected. Select a folder.'):notice==='denied'?label('Google Drive 연결을 취소했습니다.','Google Drive connection canceled.'):label('Google Drive에 연결하지 못했어요. 선택한 계정과 Google의 접근 제한 안내를 확인하고 다시 시도하세요.','Check the selected Google account and any access restrictions, then try again.')):notice === 'connected' ? label('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.', 'OneDrive is connected. Select a folder to use.')
        : notice === 'denied' ? label('OneDrive 연결을 취소했습니다.', 'OneDrive connection canceled.')
          : label('OneDrive 연결에 실패했습니다. 다시 시도하세요.', 'Could not connect OneDrive. Try again.')}
    </p>}
    {error && !driveDialog && <p role="alert"><UiMessage text={error}/></p>}
    {legacyRenewal&&<PluginConnectDialog title={label('기존 폴더 설정 유지','Keep linked folder settings')} icon={providerIcon(legacyRenewal.provider)} busy={busy} onClose={()=>setLegacyRenewal(undefined)}>
      <p>{label('이전에 연결한 계정의 식별자를 확인할 수 없습니다. 새 인증에서 다음 폴더가 동일한 연결 대상으로 확인되면 기존 폴더·라벨·권한 설정에 새 인증을 적용합니다. 같은 서비스 계정을 선택해 주세요.','The prior account identifier could not be verified. If the new authorization can verify these exact linked folders, its credentials will be applied to the existing folders, labels and permissions. Select the same provider account.')}</p>
      <ul>{legacyRenewal.roots.map(root=><li key={root.id}>{root.name}</li>)}</ul>
      <button type="button" className="plugin-connect-primary primary" disabled={busy} onClick={()=>{const chosen=legacyRenewal;setLegacyRenewal(undefined);connectDrive(chosen.provider,chosen.id,true);}}>{label('기존 폴더와 권한 유지에 동의하고 갱신','Confirm existing folder and permission binding, then renew')}</button>
    </PluginConnectDialog>}
    {driveDialog==='mybox'?<MyboxConnect replace={replacing} close={()=>{setDriveDialog(undefined);setReplacing(undefined)}} connected={entry=>{
      setDriveDialog(undefined);
      setCatalog(c=>c&&({...c,connections:[...c.connections.filter(x=>x.id!==replacing?.id),entry]}));
      const renewed=!!replacing;setReplacing(undefined);if(renewed){window.dispatchEvent(new Event('cibo-personal-auth-changed'));managePlugin('storage','mybox',entry.id);notify({message:label('인증을 갱신했습니다. 기존 설정을 유지했습니다.','Authentication renewed. Existing settings were kept.')});}else{closeSettings();showNewConnection();open(entry.id);}
    }}/>:driveDialog && <PluginConnectDialog title={providerName(driveDialog)}
      icon={providerIcon(driveDialog)} busy={busy} onClose={() => { setDriveDialog(undefined); setError(''); }}>
      <ol className="connection-howto"><li>{label('아래 연결 버튼으로 서비스 로그인 화면을 엽니다. 별도의 API 키는 필요하지 않습니다.','Select Connect to open the provider sign-in. No separate API key is required.')}</li><li>{label('사용할 개인 계정으로 로그인하고 필요한 권한을 확인하여 허용합니다.','Sign in with the account you want to use and review the permissions.')}</li><li>{label('Cibo Drive로 돌아오면 사용할 폴더를 선택하고 AI 에이전트 권한을 확인하세요.','When you return to Cibo Drive, select folders and review AI permissions.')}</li></ol>
      <p><a href={driveDialog==='google'?'https://drive.google.com/':'https://onedrive.live.com/'} target="_blank" rel="noopener noreferrer">{label(providerName(driveDialog)+' 계정 열기', 'Open '+providerName(driveDialog))} ↗</a></p>
      <label className="google-connect-write"><input type="checkbox" disabled={busy} checked={syncOnConnect} onChange={e=>setSyncOnConnect(e.target.checked)}/>{driveDialog==='onedrive'?label('파일 업로드·폴더 생성·이름 변경·휴지통 이동을 위한 쓰기 권한 요청','Request write access to upload files, create folders, rename items and move them to the recycle bin'):label('파일 업로드·폴더 생성 및 SVN 동기화 쓰기 권한 요청','Request write access for uploads, folder creation and SVN sync')}</label>
      <p>{driveDialog==='google'&&syncOnConnect?label('Google Drive 전체 읽기·쓰기 권한을 한 번에 요청합니다. 동기화는 폴더 연결 후 선택한 작업을 확인할 때만 실행됩니다.','Request read and write access to your entire Google Drive together. Sync runs only when you confirm selected actions.'):driveDialog==='google'?label('Google에서 드라이브 전체 읽기 권한을 요청합니다. 폴더 선택 후 Cibo Drive에는 선택한 폴더와 하위 항목만 표시됩니다. 파일을 수정하지 않습니다.','Google requests read access to your entire Drive. After setup Cibo shows only the selected folder and its contents. Files are not modified.'):syncOnConnect?label('Microsoft에 OneDrive 파일 읽기·쓰기 권한을 요청합니다. Cibo Drive에서 사용할 폴더는 로그인 후 선택하세요.','Microsoft will request read and write access to your OneDrive files. Choose folders after sign-in.'):label('OneDrive 파일 읽기 권한만 요청합니다. 쓰기 권한은 나중에 내 연결에서 추가할 수 있습니다.','Read-only access to OneDrive files. You can add write access later in My connections.')}</p>
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <button type="button" className="plugin-connect-primary preview-primary" disabled={busy} onClick={() => connectDrive(driveDialog)}>
        {busy ? <PluginConnectionProgress>{label('로그인 화면을 여는 중…', 'Opening sign-in…')}</PluginConnectionProgress>
          : label('연결', 'Connect')}
      </button>
    </PluginConnectDialog>}
    <div className="plugin-directory" data-collection={pluginLayout.layout} data-view={pluginTab} data-settings={settings ? true : undefined}>
    {showStorage && <section className="plugin-directory-group">
    {!settings && <header><h2>{pluginTab === 'browse' ? label('저장소', 'Storage') : label('연결된 저장소','Connected storage')}</h2></header>}
    {!catalog && !error && <ContentSkeleton layout="plugins" label={label('연결 목록을 불러오는 중…','Loading connections…')} />}
    {catalog && (pluginTab === 'browse' ? storageProviders.map(provider => {
      const entries=storageConnections.filter(c=>c.provider===provider.id);
      const single=entries.length===1?entries[0]:undefined;
      return <article key={provider.id} className="plugin-card">
      {providerIcon(provider.id)}
      <div><strong>{providerName(provider.id)}</strong><p>{provider.id==='mybox'?label('개인 폴더를 연결하고 에이전트와 파일을 찾거나 새로 저장합니다.','Browse personal folders and create files with an agent.'):provider.id==='google'?label('내 드라이브의 작업 폴더를 연결하고 기존 파일을 찾아봅니다.','Connect a folder in My Drive and browse its files.'):label('클라우드에 파일을 저장하고 기기 간에 동기화하거나 공유합니다.', 'Store, sync, and share files with Microsoft’s cloud storage.')}</p></div>
      <div className="plugin-actions">
        {entries.length || provider.configured
          ? <PluginBrowseActions name={providerName(provider.id)} disabled={busy} connectAnother
              onManage={entries.length ? () => managePlugin('storage', provider.id, single?.id) : undefined}
              onOpen={single?.configured ? () => open(single.id) : undefined}
              onConnect={provider.configured ? () => { setError(''); setSyncOnConnect(false); setDriveDialog(provider.id); } : undefined}
              removals={entries.map((entry) => ({
                id: entry.id, name: connectionName(entry), remove: () => removeConnection(entry.id),
              }))}/>
          : <span className="personal-muted">{label('서버 설정 필요','Server setup required')}</span>}
      </div>
    </article>}) : storageConnections.length ? storageConnections.map(entry =>
      !settings ? <PluginConnectionRow key={entry.id} icon={providerIcon(entry.provider)}
        name={connectionName(entry)} detail={providerName(entry.provider)} onSettings={() => managePlugin('storage', entry.provider, entry.id)}/>
      : <article className="plugin-card plugin-settings-card" key={entry.id}>
      {providerIcon(entry.provider)}
      <div><h2>{connectionName(entry)}</h2><p>{providerName(entry.provider)}</p></div>
      <div className="plugin-actions">
        <button type="button" disabled={busy} onClick={() => open(entry.id)}>
          {entry.configured ? label('드라이브 열기', 'Open drive') : label('폴더 선택','Select folder')}
        </button>
        <button type="button" disabled={busy} onClick={()=>entry.provider==='mybox'?(setReplacing(entry),setDriveDialog('mybox')):connectDrive(entry.provider,entry.id)}>{label('인증 갱신','Renew authentication')}</button>
        {entry.provider==='onedrive'&&entry.writeAccess===false&&<button type="button" disabled={busy} onClick={()=>void run(async()=>{
          const result=await post(base+'/start',{provider:'onedrive',upgradeDrive:entry.id});
          if(result.alreadyWritable){window.location.reload();return;}
          window.location.assign(result.url);
        })}>{label('쓰기 권한 추가','Add write access')}</button>}
        {disconnect === entry.id ? <>
          <button type="button" data-remove disabled={busy} onClick={() => void run(async () => {
            await removeConnection(entry.id);
            notify({ message: entry.provider==='mybox'?label('MYBOX 연결을 해제했습니다.','MYBOX disconnected.'):entry.provider==='google'?label('Google Drive 연결을 삭제했습니다.','Google Drive disconnected.'):label('OneDrive 연결을 삭제했습니다.', 'OneDrive connection removed.') });
          })}>
            {label('계정 해제 확인', 'Confirm disconnect')}
          </button>
          <button type="button" disabled={busy} onClick={() => setDisconnect(undefined)}>{label('취소','Cancel')}</button>
        </> : <button type="button" data-remove disabled={busy} onClick={() => setDisconnect(entry.id)}>
          {label('계정 연결 해제', 'Disconnect account')}
        </button>}
      </div>
      {disconnect===entry.id&&<p className="plugin-settings-section" role="alert">{label('이 계정에 연결된 모든 폴더가 목록에서 사라집니다. 원본 파일은 유지됩니다.','All linked folders will be disconnected. Original files will be kept.')}</p>}
      <section className="plugin-settings-section" aria-label={label('인증 상태','Authentication status')}>
        <h3>{label('인증 상태','Authentication status')}</h3>
        <p>{entry.auth?.state==='reauth_required'?label('인증 갱신이 필요합니다.','Authentication needs renewal.'):entry.auth?.state==='expiring'?label('7일 이내 인증 만료 예정','Authentication expires within 7 days'):label('연결 설정이 유지됩니다.','Connection settings are kept.')}</p>
        <p>{entry.auth?.expiresAt?label('만료일','Expires')+' · '+new Date(entry.auth.expiresAt).toLocaleString(label('ko-KR','en-US')):label('제공자가 만료일을 알리지 않았습니다.','The provider has not supplied an expiry date.')}</p>
        <small>{label('같은 서비스 계정으로 인증하면 기존 연결 및 폴더 설정을 유지합니다.','Renew using the same provider account to keep the existing connection and folders.')}</small>
        {entry.provider==='mybox'&&<form className="personal-mail-form" onSubmit={event=>{event.preventDefault();const date=new FormData(event.currentTarget).get('expiry');void run(async()=>{updateConnection(await post(base+'/mybox/'+entry.id+'/expiry',{expiresAt:date?new Date(String(date)).toISOString():null,revision:entry.revision}));window.dispatchEvent(new Event('cibo-personal-auth-changed'));});}}><label>{label('토큰 만료일 (MYBOX에서 확인)','Token expiry (see MYBOX)')}<input type="datetime-local" name="expiry" defaultValue={entry.auth?.expiresAt?new Date(new Date(entry.auth.expiresAt).getTime()-new Date(entry.auth.expiresAt).getTimezoneOffset()*60000).toISOString().slice(0,16):''}/></label><button disabled={busy}>{label('만료일 저장','Save expiry')}</button></form>}
      </section>
      <FolderLinks entry={entry} changed={updateConnection} open={rootId=>open(entry.id,rootId)}/>
      {entry.provider==='mybox'&&entry.configured&&<MyboxPermissions entry={entry} changed={updateConnection}/>}
      {entry.provider==='google'&&entry.configured&&<GoogleReviewSettings key={JSON.stringify(entry.roots)} path={connectionPath(entry)}/>}
    </article>) : <PluginDirectoryEmpty message={storageProviders.length===1&&storageProviders[0].id==='mybox'?label('연결된 MYBOX 계정이 없습니다.','No MYBOX accounts connected.'):storageProviders.some(p=>p.id==='google'&&(p.configured||storageProviders.length===1))?label('연결된 저장소가 없습니다.','No storage connected.'):label('연결된 OneDrive 계정이 없습니다.', 'No OneDrive accounts connected.')}
          action={label('저장소 찾아보기', 'Browse storage')} onAction={() => browseConnections('storage', pluginQuery)} />)}
    </section>}
    {(showSvn||showGitLab)&&<section className="plugin-directory-group version-providers" aria-label={label('버전 관리','Version control')}>
    {!settings&&<header><h2>{label('버전 관리','Version control')}</h2></header>}
    {showSvn && <PersonalSvn active={workspaceActive} tab={pluginTab} onConnected={showNewConnection} onBrowse={() => browseConnections('version', pluginQuery)}
      onManage={(id)=>managePlugin('version', '', id)} settingsId={settings?.id} onSettingsBack={closeSettings}/>}
    {showGitLab&&<PersonalGitLab tab={pluginTab} settingsId={settings?.id} onManage={id=>managePlugin('version','gitlab',id)} back={closeSettings} browse={()=>browseConnections('version','gitlab')}/>}
    </section>}
    {showMail && <PersonalMail initialProvider={flow?.action==='connect'&&(flow.provider==='bizbee'||flow.provider==='naver')?flow.provider:undefined} tab={pluginTab} onConnected={(provider,id)=>flow?managePlugin('mail',provider,id):showNewConnection()} onBrowse={() => browseConnections('mail', pluginQuery)}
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

  if (mode === 'personal' && active) {
    return <PersonalFolder key={JSON.stringify([accountId,active.id])} accountId={accountId} connection={active} initialRoot={requestedRoot??initialRoot}
    onBack={() => { setSelected(undefined); setPluginTab('connected'); managePlugin('storage',active.provider,active.id);onMode('plugins'); }}
    onChange={updateConnection} />;
  }

  const title = mode === 'personal' ? label('개인 저장소','Personal storage') : label('통합 검색','Search across storage');
  return (
    <section className="personal-workspace" aria-labelledby="personal-workspace-title">
      <WorkspaceHero className="personal-heading" scene={mode==='personal'?'personal':'storageSearch'}>
        <h1 id="personal-workspace-title">{title}</h1>
        {mode === 'personal' && !active && (
          <button type="button" onClick={() => onMode('plugins')}>
            <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
          </button>
        )}
      </WorkspaceHero>
      {error && <p role="alert"><UiMessage text={error}/></p>}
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

function PersonalFileDetails({ navigation, thumbnailOnly=false, entry, path, root, onClose, location }: {
  navigation?:ReactNode; thumbnailOnly?:boolean; entry: Pick<Entry, 'id'|'name'|'preview'> & Partial<Pick<Entry, 'size'|'mimeType'|'createdAt'|'modifiedAt'>>;
  path: string; root: string; onClose: () => void; location?: string;
}) {
  const { label } = useDriveLocale();
  const mybox=path.startsWith('personal-drives/mybox/');
  const google=path.startsWith('personal-drives/google/');
  const preview = fileUrl(path, root, entry.id, 'preview');
  const thumbnail = fileUrl(path, root, entry.id, 'thumbnail', true);
  const date = (value: string) => new Date(value).toLocaleString(label('ko-KR', 'en-US'));
  const fileType = entry.name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? entry.mimeType;
  return (
    <PreviewDetailsPanel title={entry.name} onClose={onClose}>
      {navigation}
      <LabelDetails items={[entry]}/>
      {!mybox&&!google&&<PreviewMedia key={preview} src={!thumbnailOnly && (entry.preview==='pdf' || entry.preview==='image') ? preview : thumbnail} alt={entry.name}
        pdf={!thumbnailOnly && entry.preview === 'pdf'} fallback={!thumbnailOnly && entry.preview === 'image' ? thumbnail : undefined} />}
      <dl>
        {fileType && <><dt>{label('형식', 'Type')}</dt><dd>{fileType}</dd></>}
        {entry.size != null && <><dt>{label('크기', 'Size')}</dt><dd>{fileSize(entry.size)}</dd></>}
        {location && <><dt>{label('위치','Location')}</dt><dd>{location}</dd></>}
        {entry.createdAt && <><dt>{label('생성일', 'Created')}</dt><dd>{date(entry.createdAt)}</dd></>}
        {entry.modifiedAt && <><dt>{label('수정일', 'Modified')}</dt><dd>{date(entry.modifiedAt)}</dd></>}
      </dl>
      {!(mybox && navigation && !entry.preview) && <a className="personal-item-link" href={fileUrl(path, root, entry.id, 'open')} target="_blank" rel="noreferrer">
        {mybox?label('MYBOX 파일 다운로드','Download MYBOX file'):google?label('Google Drive에서 원문 열기','Open original in Google Drive'):label('OneDrive에서 원문 열기', 'Open original in OneDrive')}<ArrowUpRight size={14} aria-hidden />
      </a>}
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
      {error && <p role="alert"><UiMessage text={error}/></p>}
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
