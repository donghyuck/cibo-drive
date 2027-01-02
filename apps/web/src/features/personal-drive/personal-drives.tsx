import { useListLayout } from '../workspace/list-controls';
import { FileLayoutSwitch } from '../../shared/ui/workspace-buttons';
import { UiMessage,useDriveLocale } from '../../shared/i18n/drive-language';
import { MyboxConnect,MyboxPermissions } from './mybox';
import { PersonalGitLab } from './personal-gitlab';
import { GoogleReviewSettings } from '../workspace/google-review-access';
import { PersonalMail } from '../mail/personal-mail';
import { PluginBrowseActions,PluginConnectDialog,PluginConnectionProgress,PluginConnectionRow,PluginDirectoryEmpty,PluginDirectoryPage,PluginDirectoryToolbar,directoryProviders,type PluginCategory,type PluginView } from '../workspace/plugin-directory';
import { PersonalSvn } from '../svn/personal-svn';
import { Cloud,Plus } from 'lucide-react';
import { useContext,useEffect,useRef,useState } from 'react';
import { api,post } from '../../shared/api/drive-api';
import { OperationNoticeContext } from '../workspace/operation-toast';
import { WorkspaceHero } from '../workspace/workspace-hero';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { FolderLinks,connectionPath } from './personal-folder-links';

import { type PersonalWorkspace,type Connection,type Catalog,base,providerName,providerIcon,connectionName,type Handoff } from './personal-model';
import { PersonalFolder } from './personal-folder';
import { StorageSearch } from './storage-search';
export type { PersonalWorkspace, DriveAuth, Connection, Handoff } from './personal-model';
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
