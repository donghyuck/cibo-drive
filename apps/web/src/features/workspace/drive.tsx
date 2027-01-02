'use client';
import { usePage,DetailNavigation,DetailSurface } from './list-controls';
import { SearchInput,IconButton,Button } from '../../shared/ui/ui-controls';
import { UiMessage,UiText as LocalizedUiText,useDriveLocale as useUiLocale,LanguageSelector,LanguageSettings,useDriveLocale } from '../../shared/i18n/drive-language';
import { OAuthConsent } from './oauth-consent';
import { ModelSettings } from '../settings/model-settings';

import { MailApprovalLink } from '../mail/mail-approval';
import { GoogleApprovalLink } from '../svn/google-commit-approval';
import { ReviewLink } from './ai-history';
import { TeamInvites } from '../settings/member-auto-approval';
import { LoadingImage } from '../../shared/ui/loading-image';
import { OperationNoticeContext,OperationToast,type OperationNotice } from './operation-toast';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { LoadingStatus } from './loading-status';
import { DriveTheme,ThemeSettings,ThemeSwitch,useDriveAppearance } from '../../shared/theme/drive-theme';
import { ArrowUpRight,X } from 'lucide-react';
import { CatalogTypes,type CatalogTypeDefinition } from './catalog-fields';
import { DocumentTypeSettings } from '../settings/document-type-settings';
import { StorageSettings,type StorageRoot } from '../settings/storage-settings';
import { NotificationCenter } from './notification-center';
import { UploadSettings } from '../settings/upload-settings';
import { BackupSettings } from '../settings/backup-settings';
import { IndexOperations,ModelUsage } from '../settings/index-operations';
import { McpConnections } from '../settings/mcp-connections';
import { HomeServices } from './home-services';
import { ApprovalNotice,onboardingKey } from './first-use';
import { Sidebar,type WorkspaceView } from './sidebar';
import { WorkspaceSettings,type SettingsPanel } from '../settings/workspace-settings';
import { FileBrowser,type Folder,type FolderPath } from '../team-drive/file-browser';
import { FilePreview } from '../team-drive/file-preview';
import { recordRecentDocument,type AvailableRecentFile } from './recent-documents';
import { ReadingRoom } from '../reader/reading-room';
import { PersonalDriveWorkspace,type Connection } from '../personal-drive/personal-drives';
import { api,expectTeam,post } from '../../shared/api/drive-api';
import Script from 'next/script';
import { useCallback,useEffect,useRef,useState } from 'react';

import { DriveHome, type PersonalHomeRoot } from './drive-home';
import { LocationSettings, AgentScopePreview } from '@cibo/demo';
import { StoragePlugins } from '@cibo/demo';
import { PersonalFiles } from '@cibo/demo';
import { StoragePermissions } from '../settings/storage-permissions';
import { PersonalTrashPage } from '../team-drive/trash-page';
import { DriveConnectionLayout } from './location-browser';
import { designPreview, saved } from '../../shared/preferences';
import { folders, locations } from '@cibo/demo';

import { type Account,accountRoles,accountStatuses,CloseAccount,AccountForm } from '../settings/account-form';
type Google = {
  accounts: {
    id: {
      initialize(options: {
        client_id: string;
        callback: (result: { credential: string }) => void;
      }): void;
      renderButton(element: HTMLElement, options: object): void;
    };
  };
};
declare global {
  interface Window {
    google?: Google;
  }
}

export default function Drive() {
  const {t:localizedUi}=useUiLocale();

  const [user, setUser] = useState<Account | null>(null);
  const [personalHome,setPersonalHome]=useState<{ownerId:string; connections:Connection[] | null; roots:PersonalHomeRoot[]}>();
  const personalHomeRoots = personalHome?.ownerId === user?.id ? personalHome?.roots ?? [] : [];
  const [openPersonalRoot,setOpenPersonalRoot]=useState<PersonalHomeRoot>();
  const [previewNotice,setPreviewNotice]=useState<OperationNotice|null>(null);
  const dismissPreviewNotice=useCallback(()=>setPreviewNotice(null),[]);
  const [accounts, setAccounts] = useState<Account[]>([]);

  const [pendingMemberCount,setPendingMemberCount]=useState(0);
  const [folder, setFolder] = useState<Folder | null>(null);
  const [roots, setRoots] = useState<StorageRoot[]>([]);
  const [rootVisit, setRootVisit] = useState(0);
  const [browsedRoot, setBrowsedRoot] = useState<string>();
  const previewConnection = designPreview ? locations().find(root => root.id === browsedRoot) : undefined;
  const personalConnection = previewConnection?.personal ? previewConnection : undefined;
  const driveConnection = previewConnection ?? roots.find(root => root.id === browsedRoot);
  const [driveHome,setDriveHome]=useState(true);
  const [recentPreview,setRecentPreview]=useState<AvailableRecentFile|null>(null);
  const recentPreviewTrigger=useRef<HTMLButtonElement|null>(null);
  function closeRecentPreview() {
    const trigger=recentPreviewTrigger.current;
    recentPreviewTrigger.current=null;
    setRecentPreview(null);
    if(trigger)requestAnimationFrame(()=>{if(trigger.isConnected)trigger.focus({preventScroll:true});});
  }
  function openRecentFolder(file:AvailableRecentFile) {
    recentPreviewTrigger.current=null;
    setRecentPreview(null);
    void act(()=>selectRoot(file.parent_id,{location:file.location.slice(0,-1),ancestor_ids:file.ancestor_ids.slice(0,-1)}));
  }
  const [scope,setScope]=useState('');
  const navigationRequest = useRef(0);
  const [rootLoading, setRootLoading] = useState(false);
  const [pendingStorage,setPendingStorage]=useState<{name:string;personal:boolean;layout:'list'|'grid'}>();
  const [switchingTeam, setSwitchingTeam] = useState(false);
  const loadedTeam = useRef<number | null>(null);
  async function refreshRoots() {
    if (canSearch) setRoots(await api('storage-roots'));
  }
  async function selectRoot(id: string, path?: FolderPath) {
    const request = ++navigationRequest.current;
    setDriveHome(false);
    setRootLoading(true);
    if(designPreview){
      const folder=folders.find(item=>item.id===id);
      const root=locations().find(item=>item.id===(folder?.parent_id ?? id));
      const personal=Boolean(root?.personal);
      let layout:'list'|'grid'='list';
      if(personal) layout=saved('personal-file-layout','list');
      else if(localStorage.getItem('cibo-view')==='grid' ||
        (!localStorage.getItem('cibo-view') && matchMedia('(min-width:761px)').matches)) layout='grid';
      setPendingStorage({name:root?.name ?? folder?.name ?? '드라이브',personal,layout});
    }
    setSettings(null);
    setWorkspace('files');
    try {
      const next = await api('folder?id=' + encodeURIComponent(id));
      if (request !== navigationRequest.current) return;
      const url = new URL(location.href);
      if (url.searchParams.has('file')) history.replaceState(null, '', url.pathname);
      setFolder({...next,...path && {location:path.location, ancestor_ids:path.ancestor_ids}});
      setBrowsedRoot(path?.ancestor_ids?.[0] ?? folders.find(f=>f.id===next.current.id)?.parent_id ?? next.current.id);
      setRootVisit(n => n + 1);
    } finally {
      if (request === navigationRequest.current) setRootLoading(false);
    }
  }
  const theme = useDriveAppearance();
  const locale = useDriveLocale();
  const {label} = locale;
  const [signingIn, setSigningIn] = useState(false);
  const [restore,setRestore]=useState<{credential:string;id:string;until:string}|null>(null);
  const [restoring,setRestoring]=useState(false);
  const [restoreFailed,setRestoreFailed]=useState(false);
  const signInDialog = useRef<HTMLDialogElement>(null);
  const [clientId, setClientId] = useState('');
  const [loginError, setLoginError] = useState(false);
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceView>('files');
  const [googleNotice,setGoogleNotice]=useState(false);
  const [connectionNotice, setConnectionNotice] = useState<'connected' | 'connected-write' | 'renewed' | 'denied' | 'failed' | null>(null);
  const [personalSettings,setPersonalSettings]=useState<{handoff?:import("../personal-drive/personal-drives").Handoff;id?:string;category?:import('./plugin-directory').PluginCategory;connected?:boolean;request:number}>();
  function browseServices(category:import('./plugin-directory').PluginCategory,connected=false) {
    setConnectionNotice(null);
    setGoogleNotice(false);
    setPersonalSettings({category,connected,request:Date.now()});
    setOpenPersonalRoot(undefined);
    setWorkspace('plugins');
    setSettings(null);
  }
  useEffect(() => {
    const url = new URL(location.href);
    // Existing search screens remain directly addressable; the sidebar is focused on storage and keywords.
    const view = url.searchParams.get('view');
    if (view === 'evidence' || view === 'storage-search') {
      setWorkspace(view);
      url.searchParams.delete('view');
      history.replaceState(null, '', url);
    }
    const outcome = url.searchParams.get('personalDrive');
    if(url.searchParams.get('appFiles')==='1'&&outcome==='connected'){
      setFinishedApp(true);url.searchParams.delete('appFiles');
    }
    if (outcome === 'connected' || outcome === 'connected-write' || outcome === 'renewed' || outcome === 'denied' || outcome === 'failed') {
      setGoogleNotice(url.searchParams.get('driveProvider')==='google');
      url.searchParams.delete('driveProvider');
      setConnectionNotice(outcome);
      const renewed=url.searchParams.get('renewedDrive');if(renewed)setPersonalSettings({id:renewed,request:Date.now()});
      url.searchParams.delete('renewedDrive');
      setWorkspace('plugins');
      url.searchParams.delete('personalDrive');
      history.replaceState(null, '', url);
    }
  }, []);
  const [settings, setSettings] = useState<SettingsPanel | null>(null);
  const canManage = (user?.service_role ?? user?.role) === 'admin' && user?.status === 'active';
  const canViewIndex = canManage && Boolean(user.space_id);
  const canManageTeam = user?.status === 'active' && user.role === 'admin' && Boolean(user.space_id);
  const canSearch = user?.status === 'active' && Boolean(user.space_id);
  const personalOwner = user?.id;
  const updatePersonalRoots = useCallback((connections: Connection[]) => {
    if (!personalOwner) return;
    setPersonalHome({ownerId:personalOwner, connections, roots:connections.flatMap(connection => connection.roots.map(root => ({
      id:connection.id + ':' + root.id, connectionId:connection.id, folderId:root.id, provider:connection.provider, name:(connection.provider==='mybox'?'MYBOX · ':connection.provider==='google'?'Google Drive · ':'OneDrive · ') + root.name,
    })))});
  }, [personalOwner]);
  useEffect(() => {
    if (designPreview || !personalOwner || user.status !== 'active' || workspace !== 'files') return;
    const controller = new AbortController();
    const signal = controller.signal;
    void api('personal-drives',{signal}).then((catalog:{connections:Connection[]}) => {
      if (!signal.aborted) updatePersonalRoots(catalog.connections);
    }).catch(() => { if (!signal.aborted) setPersonalHome({ownerId:personalOwner,connections:null,roots:[]}); });
    return () => controller.abort();
  }, [personalOwner,user?.status,workspace,updatePersonalRoots]);
  function openHomeLocation(id:string, path?:FolderPath) {
    const personal = personalHomeRoots.find(root=>root.id===id);
    if (!personal) {void act(()=>selectRoot(id,path));return;}
    setOpenPersonalRoot(personal);
    setWorkspace('personal');
    setSettings(null);
  }
  const canTrash = Boolean(canSearch && (user.role !== 'viewer' || user.purge));
  const [catalogTypes,setCatalogTypes] = useState<CatalogTypeDefinition[]>([]);
  const accountId = user?.id;
  useEffect(()=>{
    if (!canSearch && !canManage) return;
    const controller = new AbortController();
    void api('document-types',{signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) setCatalogTypes(value);
    }).catch(()=>{});
    return ()=>controller.abort();
  },[canSearch,canManage,accountId]);
  const canOpenSetting = (key:SettingsPanel) => key==='plugins' ? designPreview : key === 'team-storage' ? canManageTeam
    : key === 'indexing' ? canManageTeam || canViewIndex : key === 'usage' ? canViewIndex
    : key === 'models' || key === 'accounts' || key === 'backup' || key === 'storage' || key === 'document-types' ? canManage : Boolean(user);
  const settingsPanel = settings && canOpenSetting(settings) ? settings : settings ? 'profile' : null;
  const [memberQuery,searchMembers]=useState('');
  const [pickedMembers,pickMembers]=useState<string[]>([]);
  const [memberPopup,setMemberPopup]=useState(false);
  const [memberId,inspectMember]=useState<string>();
  const [memberOrder,sortMembers]=useState(0);
  const members=accounts.filter(account=>account.email.toLowerCase().includes(memberQuery.trim().toLowerCase()))
    .sort((a,b)=>memberOrder ? memberOrder*a.email.localeCompare(b.email) : Number(b.status==='pending')-Number(a.status==='pending'));
  const memberList=usePage(members,JSON.stringify([accountId,memberQuery,memberOrder]),10);
  const memberIndex=members.findIndex(account=>account.id===memberId);
  const member=members[memberIndex];
  const chosenMembers=accounts.filter(account=>pickedMembers.includes(account.id));
  const pageCount=memberList.items.filter(account=>pickedMembers.includes(account.id)).length;
  useEffect(()=>{
    searchMembers('');pickMembers([]);inspectMember(undefined);sortMembers(0);
  },[accountId]);
  async function copyMembers(){
    await navigator.clipboard.writeText(chosenMembers.map(account=>account.email).join(', '));
    setPreviewNotice({tone:'success',message:label('이메일 주소를 복사했습니다.','Email addresses copied.')});
  }
  const memberRequest = useRef(0);
  const appliedMembers = useRef(0);
  const accessRevision = useRef(0);
  const loadMembers = useCallback(async (signal?:AbortSignal) => {
    const request = ++memberRequest.current;
    const members:Account[] = await api('admin/accounts',{signal});
    if (signal?.aborted || request < appliedMembers.current) return;
    appliedMembers.current=request;
    setAccounts(members);
    setPendingMemberCount(members.filter(member=>member.status==='pending').length);
  },[]);
  useEffect(()=>{
    if(!canManage||designPreview){setPendingMemberCount(0);return;}
    const controller=new AbortController();
    const {signal}=controller;
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function poll(){
      try {
        if(settingsPanel==='accounts'){
          await loadMembers(signal);
        } else {
          const {count}=await api('admin/accounts/pending-count',{signal});
          if(!signal.aborted) setPendingMemberCount(count);
        }
      } catch(error) {
        if(!signal.aborted && settingsPanel==='accounts') setMessage((error as Error).message);
      } finally {
        if(!signal.aborted) timer=setTimeout(poll,30_000);
      }
    }
    void poll();
    return ()=>{appliedMembers.current=++memberRequest.current;controller.abort();clearTimeout(timer);};
  },[canManage,user?.id,user?.space_id,settingsPanel,loadMembers]);

  const spaceId=user?.space_id;
  useEffect(()=>{
    if(designPreview || !accountId || !spaceId || !canSearch) return;
    let pending:AbortController | undefined;
    let retry:ReturnType<typeof setTimeout> | undefined;
    const events = new EventSource('/api/me/access-events');
    async function syncAccess(){
      clearTimeout(retry);
      pending?.abort();
      pending=new AbortController();
      const {signal}=pending;
      try {
        const current:Account=await api('me',{signal});
        if(signal.aborted) return;
        accessRevision.current++;
        setUser(previous=>{
          if(!previous || previous.id!==accountId || previous.space_id!==spaceId) return previous;
          const allowed=current.id===accountId && current.space_id===spaceId && current.status==='active';
          const purge=allowed && Boolean(current.purge);
          const role=allowed ? current.role : 'viewer';
          if(previous.purge===purge && previous.role===role) return previous;
          return {...previous,purge,role};
        });
      } catch {
        if (signal.aborted) return;
        accessRevision.current++;
        retry=setTimeout(syncAccess,5000);
        setUser(previous=>previous && previous.id===accountId && previous.space_id===spaceId
          ? {...previous,purge:false} : previous);
      }
    }
    events.onmessage=syncAccess;
    events.onerror=syncAccess;
    window.addEventListener('focus',syncAccess);
    return ()=>{
      clearTimeout(retry);
      events.close();
      pending?.abort();
      window.removeEventListener('focus',syncAccess);
    };
  },[accountId,spaceId,canSearch]);
  const showDriveHome = driveHome && workspace === 'files' && user?.status === 'active' &&
    (typeof window === 'undefined' || !new URLSearchParams(window.location.search).has('file'));
  const [oauthRequest, setOAuthRequest] = useState<Record<
    string,
    string
  > | null>(null);
  const [approving, setApproving] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.get('cibo_oauth') === '1')
      setOAuthRequest(Object.fromEntries(params));
  }, []);
  const [readingQuery, setReadingQuery] = useState('');
  const [sessionChecked, setSessionChecked] = useState(false);
  const [uploadLimit, setUploadLimit] = useState<number>();
  const login = useRef<HTMLDivElement>(null);
  async function refresh() {
    const request = ++navigationRequest.current;
    const revision=accessRevision.current;
    const me: Account = await api('me');
    if (request !== navigationRequest.current) return;
    const teamChanged = loadedTeam.current !== me.space_id;
    loadedTeam.current = me.space_id;
    expectTeam(me.space_id);
    // A live grant change may already have superseded this navigation response.
    setUser(previous=>previous && previous.id===me.id && previous.space_id===me.space_id &&
      revision!==accessRevision.current ? {...me,role:previous.role,purge:previous.purge} : me);
    if (teamChanged) {
      setRoots([]);
      setBrowsedRoot(undefined);
      setFolder(null);
      setUploadLimit(undefined);
    }
    if (new URLSearchParams(location.search).get('read') === '1') return me;
    const current = me.status === 'active' && me.space_id
      ? await api('folder').catch(error => {
          if (error.status === 404) return null;
          throw error;
        })
      : null;
    if (request !== navigationRequest.current) return;
    setRoots(current?.roots ?? []);
    setFolder(previous => current ? (previous ?? current) : null);
    setBrowsedRoot(previous => current ? (previous ?? current.current.id) : undefined);
    return me;
  }
  async function act(fn: () => Promise<unknown>) {
    setMessage('');
    try {
      await fn();
    } catch (e) {
      setMessage((e as Error).message);
    }
  }
  async function switchTeam(id: number) {
    if (switchingTeam) return;
    setSwitchingTeam(true);
    await act(async () => {
      try {
        await post('teams/active', { spaceId: id });
        location.replace(location.pathname + location.hash);
      } catch (error) {
        setSwitchingTeam(false);
        throw error;
      }
    });
  }
  useEffect(() => {
    const search = window.location.search;
    const openingReader = new URLSearchParams(search).get('read') === '1';
    if (openingReader) setReadingQuery(search);
    void act(async () => {
      try {
        await refresh();
        if (openingReader) return;
      } catch (error) {
        if ((error as {status?: number}).status !== 401) throw error;
      }
      const config = await api('config');
      setClientId(config.clientId);
    }).finally(() => setSessionChecked(true));
  }, []);
  useEffect(() => {
    if (!signingIn || user || !clientId || !ready || !login.current || !window.google) return;
    window.google.accounts.id.initialize({
      client_id: clientId,
      callback: ({ credential }) =>
        void act(async () => {
          const result=await post('login', { credential });
          if(result?.restoreId){
            if(signInDialog.current?.open){
              setRestoreFailed(false);
              setRestore({credential,id:result.restoreId,until:result.until});
            }
            return;
          }
          await refresh();
        }),
    });
    window.google.accounts.id.renderButton(login.current, {
      theme: 'outline',
      shape: 'pill',
      size: 'large',
    });
  }, [clientId, ready, user, signingIn]);
  useEffect(() => {
    if (signingIn && !user) signInDialog.current?.showModal();
    if (user) setSigningIn(false);
  }, [signingIn, user]);
  const consent = !!(sessionChecked && user && user.status!=='pending' && oauthRequest && !readingQuery);
  const [finishedApp,setFinishedApp]=useState(false);
  const [openingApp,setOpeningApp]=useState(false);
  const [appError,setAppError]=useState('');
  const [linkVersion,setLinkVersion]=useState(0);
  useEffect(()=>{
    const changed=()=>{if(location.hash.startsWith('#connect=')){setFinishedApp(false);setPersonalSettings(undefined);setLinkVersion(v=>v+1)}};
    window.addEventListener('hashchange',changed);
    return ()=>window.removeEventListener('hashchange',changed);
  },[]);
  const pendingLink=useRef('');
  useEffect(()=>{
    if(!sessionChecked || user?.status!=='active'||readingQuery||oauthRequest)return;
    const key=/^#connect=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
    if(!key || pendingLink.current===key)return;
    pendingLink.current=key;
    history.replaceState(null,'',location.pathname);
    const account=user.id;
    void post('mcp-tokens/handoff',{key}).then(intent=>{
      setConnectionNotice(null);setSettings(null);setOpenPersonalRoot(undefined);
      setPersonalSettings({handoff:{...intent,account},request:Date.now()});
      setWorkspace('plugins');
    }).catch(()=>setMessage(label('연결 링크가 만료되었거나 계정이 다릅니다. ChatGPT에서 새 링크를 요청하세요.','Link expired or account mismatch. Ask ChatGPT for a new link.')));
  },[sessionChecked,user?.id,user?.status,readingQuery,oauthRequest,linkVersion]);
  const approvalPending = sessionChecked && user?.status === 'pending';
  async function logout() {
    await post('logout', {});
    if(user)try{sessionStorage.removeItem(onboardingKey(user.id));sessionStorage.removeItem(onboardingKey(user.id)+":source")}catch{}
    navigationRequest.current++;setRootLoading(false);setRoots([]);setBrowsedRoot(undefined);setUser(null);
    setFolder(null);setAccounts([]);setUploadLimit(undefined);
    setWorkspace('files');setSettings(null);setConnectionNotice(null);setPersonalHome(undefined);
    setOpenPersonalRoot(undefined);setPreviewNotice(null);setPersonalSettings(undefined);
  }
  const hand=personalSettings?.handoff;
  if(user?.status==='active'&&!consent&&!readingQuery&&(finishedApp||
    (!user.space_id&&hand?.account===user.id&&hand?.provider==='google'&&hand.action==='connect'))){
    return <div data-appearance={theme.appearance} style={theme.style} className="shell landing-shell oauth-shell design-preview-shell">
      <main style={{width:'min(480px,92vw)',margin:'auto',padding:'clamp(20px,5vw,36px)',background:'#1d2025',color:'#fafafa',borderRadius:24,position:'relative',zIndex:3,lineHeight:1.65,overflowY:'auto',maxHeight:'94dvh'}}>
        <div style={{display:'flex',alignItems:'center',gap:12}}><LoadingImage src="/icon.png" width="32" height="32" alt=""/>Cibo Drive → Google Drive</div>
        <h1 style={{fontSize:26,margin:'24px 0 10px',letterSpacing:'-.04em'}}>{finishedApp?label('전용 폴더를 만들었습니다','Folder created'):label('ChatGPT에서 파일 사용하기','Files for ChatGPT')}</h1>
        <small>{user.email}</small>
        <p style={{margin:'20px 0',color:'#d0d5db'}}>{finishedApp?label('ChatGPT 대화로 돌아가 “전용 폴더에 메모를 저장해 줘”라고 요청하세요. 처음 사용할 때 읽기와 저장 권한을 승인하세요.','Return to your chat and ask to save a note. Approve read and create permissions when prompted.'):label('Google Drive에 새 폴더를 만듭니다. ChatGPT는 이 폴더에서 직접 만든 텍스트 파일만 읽고 새로 저장할 수 있습니다. 기존 파일은 변경하지 않습니다.','Create a folder for reading and saving app-created text files only. Existing files remain unchanged.')}</p>
        <div style={{padding:16,borderRadius:12,background:'#30343a',marginBottom:20}}>Cibo Drive · ChatGPT<br/><small>Google Drive · drive.file</small></div>
        {appError&&<p role="alert">{appError}</p>}
        {!finishedApp&&<button disabled={openingApp} style={{background:'#53d0c1',color:'#101719',borderRadius:24,width:'100%',padding:12,fontWeight:700}} onClick={async()=>{
          setOpeningApp(true);try{const r=await post('personal-drives/start',{provider:'google',appFiles:true});location.assign(r.url)}
          catch(e){setOpeningApp(false);setAppError((e as Error).message)}
        }}>{openingApp?'…':label('Google로 계속하기','Continue with Google')}</button>}
        <a href="/" style={{display:'block',textAlign:'center',color:'#ccc',marginTop:18}}>{finishedApp?label('드라이브 열기','Open Drive'):label('취소','Cancel')}</a>
      </main></div>
  }
  if(user?.status==='active'&&!consent&&!readingQuery&&hand&&hand.account===user.id&&workspace==='plugins'){
    return <OperationNoticeContext.Provider value={setPreviewNotice}><DriveTheme.Provider value={theme}>
      <div data-appearance={theme.appearance} style={theme.style} className="shell design-preview-shell">
        <main style={{margin:'auto',width:'min(780px,94vw)',maxHeight:'96dvh',padding:20,overflow:'auto'}}>
          <a href="/" style={{display:'inline-block',marginBottom:20}}>Cibo Drive · {label('드라이브 열기','Open Drive')}</a>
          <PersonalDriveWorkspace key={personalSettings?.request} mode="plugins" active accountId={user.id} onMode={setWorkspace} notice={connectionNotice} googleNotice={googleNotice} onConnections={updatePersonalRoots} handoff={hand}/>
        </main>
      </div>
    </DriveTheme.Provider></OperationNoticeContext.Provider>
  }
  return (
    <OperationNoticeContext.Provider value={setPreviewNotice}>
    <DriveTheme.Provider value={theme}>
    <CatalogTypes.Provider value={canSearch || canManage ? catalogTypes : []}>
    <div data-appearance={theme.appearance} style={theme.style} className={(!sessionChecked || (user && readingQuery && !approvalPending) ? 'shell reading-shell' : consent ? 'shell landing-shell oauth-shell' : approvalPending ? 'shell approval-shell' : user ? 'shell drive-shell' : 'shell landing-shell') + ' design-preview-shell'}>
      {sessionChecked && (!user || readingQuery || approvalPending || consent) && <header className="drive-masthead">
        <span className="product-wordmark"><LoadingImage src="/icon.png" alt="" width="24" height="24"/>Cibo <b>Drive</b></span>
        {sessionChecked && (!user || approvalPending || readingQuery || consent) && <div className="approval-masthead-actions">{(!user||approvalPending||consent)&&<LanguageSelector/>}<ThemeSwitch />{approvalPending&&<button type="button" onClick={()=>void act(logout)}>{label('로그아웃','Sign out')}</button>}</div>}
      </header>}
      {sessionChecked && user && !readingQuery && !approvalPending && !consent && <Sidebar user={user} view={settingsPanel==='plugins' ? 'plugins' : settingsPanel ? 'settings' : workspace}
        canUsePersonal={user.status === 'active'} canSearch={canSearch} canTrash={canTrash || (!designPreview && personalHomeRoots.length > 0)} roots={canSearch ? roots : []}
        currentRoot={workspace==='personal' ? openPersonalRoot?.id : driveHome ? undefined : browsedRoot} personalRoots={personalHomeRoots} onRoot={openHomeLocation}
        switchingTeam={switchingTeam} onTeam={id=>void switchTeam(id)}
        onNavigate={next => {
          navigationRequest.current++;
          setRootLoading(false);
          if (next === 'files') {setDriveHome(true);void act(refresh);}
          if(next==='evidence')setScope('');
          if(next==='personal') setOpenPersonalRoot(undefined);
          setWorkspace(next);
          setSettings(null);
        }}
        onPlugins={() => { setPersonalSettings(undefined);if(designPreview) setSettings('plugins'); else {setOpenPersonalRoot(undefined);setWorkspace('plugins');setSettings(null);} }}
        onSettings={() => setSettings('profile')}
        onLogout={() => void act(logout)} />}
      <main className="design-preview-main">
      {user?.space_id&&<ReviewLink/>}
      {sessionChecked&&!readingQuery&&!consent&&!settingsPanel&&user?.status==='active'&&!designPreview&&<TeamInvites key={user.id} userId={user.id}/>}
      {user?.status==='active'&&!designPreview&&<MailApprovalLink key={user.id+':'+user.space_id}/>}
      {user?.status==='active'&&!designPreview&&<GoogleApprovalLink key={user.id}/>}
        {sessionChecked && !readingQuery && !consent && user?.status==='active'&&!designPreview&&
          <NotificationCenter key={user.id} accountId={user.id} pendingCount={pendingMemberCount} canManage={canManage} visible={!settingsPanel}
            onOpenDrive={id=>{setPersonalSettings({id,request:Date.now()});setOpenPersonalRoot(undefined);setWorkspace('plugins');setSettings(null);}}
            onOpenBackup={()=>setSettings('backup')}
            onOpenMembers={()=>setSettings('accounts')}/>}

        {sessionChecked && process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true' &&
          <p role="note" style={{margin:'8px 16px'}}><LocalizedUiText id="ui.design-preview-sample-workspace"/></p>}
        {message && !consent && <p role="alert"><UiMessage text={message}/></p>}
        {!sessionChecked && <section className="session-landing" aria-label={localizedUi("ui.starting-cibo-drive")}>
          <LoadingStatus>{readingQuery ? label('전용 뷰어를 여는 중…','Opening document reader…') : label('세션을 확인하는 중…','Checking session…')}</LoadingStatus>
        </section>}
        {sessionChecked && !user && (
          <section className="drive-landing">
            <LoadingImage src="/icon.png" alt="" className="landing-logo" width="100" height="100"/>
            <h1>Cibo Drive</h1>
            <p>{label('Google로 로그인하면 개인 공간이 바로 열립니다.','Sign in with Google to start using your personal space.')}<br/>{label('팀은 관리자 초대를 수락하면 참여할 수 있습니다.','Join a team by accepting an administrator’s invitation.')}</p>
            <button className="landing-login" onClick={() => setSigningIn(true)}>{label('로그인','Sign in')}</button>
            <a href="/about">{label('Cibo Drive에 대해 알아보기','About Cibo Drive')} <ArrowUpRight size={16}/></a>
            {signingIn && <Script
              src="https://accounts.google.com/gsi/client"
              onReady={() => { setLoginError(false); setReady(true); }}
              onError={() => setLoginError(true)}
            />}
            {signingIn && <dialog className="login-dialog" ref={signInDialog} aria-labelledby="login-title"
              onCancel={e=>{if(restoring)e.preventDefault()}}
              onClose={() => {setRestore(null);setSigningIn(false)}}>
              {restore ? <section className="restore-panel">
                <img src="/icon.png" width="40" height="40" alt="Cibo Drive"/>
                <h2 id="login-title">{label('이전 계정을 복구할까요?','Restore your account?')}</h2>
                <p>{label('탈퇴한 계정입니다. 아래 기한이 지나면 보관된 정보가 영구 삭제됩니다.','You closed this account. Saved information will be permanently deleted after the deadline below.')}</p>
                <div className="restore-deadline">{label('복구 기한','Restore by')}
                  <time dateTime={restore.until}>{new Date(restore.until).toLocaleString(label('ko-KR','en-US'),{dateStyle:'long',timeStyle:'short',timeZone:'Asia/Seoul'})} KST</time>
                </div>
                <h3>{label('복구되는 항목','What returns')}</h3>
                <p>{label('개인 설정과 저장소·메일 등 기존 서비스 연결 정보가 복구됩니다.','Personal settings and connection details for storage, email and other services.')}</p>
                <h3>{label('다시 필요한 권한','Access to renew')}</h3>
                <p>{label('팀에 참여하려면 관리자의 새 초대를 수락하세요. AI 접근 권한도 다시 승인해야 합니다.','Accept a new invitation from your team administrator to rejoin. You must also authorize AI access again.')}</p>
                {restoreFailed&&<p role="alert">{label('복구하지 못했습니다. 닫고 다시 로그인해 주세요.','Could not restore. Close this window and sign in again.')}</p>}
                <footer>
                  <button disabled={restoring} onClick={()=>signInDialog.current?.close()}>{label('나중에','Not now')}</button>
                  <button className="primary" disabled={restoring||restoreFailed} onClick={async()=>{
                    setRestoring(true);
                    try{
                      const response=await post('login',{credential:restore.credential,restoreId:restore.id});
                      if(response?.restoreId){setRestoreFailed(true);return}
                      await refresh();
                      setRestore(null);
                    }catch{setRestoreFailed(true)}finally{setRestoring(false)}
                  }}>{restoring?label('복구 중…','Restoring…'):label('계정 복구','Restore account')}</button>
                </footer>
              </section> : <>
              <header><h2 id="login-title">{label('Cibo Drive 로그인','Sign in to Cibo Drive')}</h2>
                <button aria-label={label('닫기','Close')} onClick={() => signInDialog.current?.close()}><X size={18}/></button></header>
              <p>{!clientId ? label('Google 로그인 설정을 확인해 주세요.','Check the Google sign-in configuration.') : loginError ? label('Google 로그인 화면을 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.','Could not load Google sign-in. Please try again.') : !ready ? label('Google 로그인을 불러오는 중…','Loading Google sign-in…') : label('Cibo Drive에서 사용할 Google 계정을 선택하세요.','Choose the Google account to use with Cibo Drive.')}</p>
              <div ref={login} /></>}
            </dialog>}
          </section>
        )}
        {sessionChecked && (user && approvalPending ? (
          <ApprovalNotice key={user.id} email={user.email} check={refresh} rejecting={approving}
            rejectConnection={oauthRequest?()=>void act(async()=>{
              setApproving(true);
              try {
                const {redirect}=await post('oauth/approve',{...oauthRequest,approve:false,spaceId:user.space_id});
                location.replace(redirect);
              } finally {setApproving(false);}
            }):undefined}/>
        ) : user && readingQuery ? (
          user.status === 'active' && user.space_id ? <ReadingRoom query={readingQuery} accountId={user.id}/> :
            <p role="alert"><LocalizedUiText id="ui.document-workspace-access-is-required"/></p>
        ) : user && oauthRequest ? (
          <OAuthConsent key={user.id+':'+user.space_id+':'+user.role+':'+oauthRequest.state} request={oauthRequest}
            email={user.email} active={user.status==='active'} viewer={user.role==='viewer'}
            team={user.space_id ? user.teams?.find(team=>team.id===user.space_id)?.name ?? localizedUi("ui.team-document-workspace") : undefined}
            busy={approving} error={message || ''} decide={decision=>void act(async()=>{
              setApproving(true);
              try {
                const {redirect}=await post('oauth/approve',{...oauthRequest,...decision,spaceId:user.space_id});
                location.replace(redirect);
              } finally {setApproving(false);}
            })}/>
        ) : user && <>
          {settingsPanel === 'plugins' && <StoragePlugins onOpen={id=>void act(()=>selectRoot(id))} onChange={refreshRoots}/>}
          {settingsPanel && settingsPanel !== 'plugins' && <WorkspaceSettings panel={settingsPanel} available={canOpenSetting} pendingCount={pendingMemberCount}
            onSelect={setSettings} onClose={() => setSettings(null)}>
            {settingsPanel === 'profile' && <section className="admin profile-settings">
              <h2>{label('계정','Account')}</h2>
              <dl><dt>{label('이메일','Email')}</dt><dd>{user.email}</dd>
                <dt>{label('역할','Role')}</dt><dd>{{admin:label('관리자','Administrator'),editor:label('편집자','Editor'),viewer:label('조회자','Viewer')}[user.role]}</dd>
                <dt>{label('상태','Status')}</dt><dd>{{active:label('활성','Active'),pending:label('승인 대기','Pending approval'),suspended:label('정지','Suspended')}[user.status]}</dd>
                <dt>{label('공간 접근','Workspace access')}</dt><dd>{user.space_id?label('허용','Granted'):label('권한 없음','Unavailable')}</dd></dl>
              <CloseAccount account={user}/>
            </section>}
            {settingsPanel === 'theme' && <ThemeSettings />}
            {settingsPanel === 'language' && <LanguageSettings />}
            {settingsPanel === 'mcp' && designPreview && <AgentScopePreview/>}
            {settingsPanel === 'mcp' && <McpConnections openPlugins={browseServices} key={user.space_id} canIssue={user.status==='active'} spaceId={user.space_id} />}
            {settingsPanel === 'storage' && (designPreview ? <LocationSettings personal={false} changed={refreshRoots}/> : <StorageSettings onRootsChanged={refreshRoots} />)}
            {settingsPanel === 'team-storage' && (designPreview ? <LocationSettings personal={false} changed={refreshRoots}/> : <StorageSettings team onRootsChanged={refreshRoots} />)}
            {settingsPanel === 'backup' && <BackupSettings />}
            {settingsPanel === 'indexing' && <IndexOperations key={user.space_id+':'+canViewIndex} canRetry={canViewIndex} openModels={canManage?()=>setSettings('models'):undefined} />}
            {settingsPanel === 'usage' && <ModelUsage key={user.space_id}/>}
            {settingsPanel === 'models' && <ModelSettings/>}
            {settingsPanel === 'document-types' && <DocumentTypeSettings onSaved={setCatalogTypes} />}
            {settingsPanel === 'accounts' && <section className="admin account-settings">
              <h2>{label('멤버 관리','Member management')}</h2>
              <TeamInvites accounts={accounts} userId={user.id}/>
              <section className="operation-block">
                <header><h3>{label('등록된 멤버','Registered members')} · {accounts.filter(a=>a.status==='pending').length}<LocalizedUiText id="ui.awaiting-approval-2" englishLeadingSpace/></h3><button type="button" onClick={()=>void act(()=>loadMembers())}><LocalizedUiText id="ui.refresh"/></button></header>
                <div className="member-toolbar">
                  <SearchInput aria-label={label('멤버 검색','Search members')} placeholder={label('이메일 검색','Find by email')} value={memberQuery}
                    onChange={e=>{searchMembers(e.target.value);inspectMember(undefined)}}/>
                  <div className="segmented-control" role="group" aria-label={label('상세 보기 방식','Detail display')}>
                    <button type="button" aria-pressed={memberPopup} onClick={()=>setMemberPopup(true)}>{label('팝업','Popup')}</button>
                    <button type="button" aria-pressed={!memberPopup} onClick={()=>setMemberPopup(false)}>{label('우측 패널','Side panel')}</button>
                  </div>
                  {chosenMembers.length>0&&<>
                    <span>{label(chosenMembers.length+'명 선택',chosenMembers.length+' selected')}</span>
                    <Button onClick={()=>void act(copyMembers)}>{label('이메일 복사','Copy emails')}</Button>
                    <Button onClick={()=>pickMembers([])}>{label('선택 해제','Clear selection')}</Button>
                  </>}
                </div>
                <div className="member-split">
                {members.length ? <div className="account-list-scroll" tabIndex={0} aria-label={label('등록된 사용자 목록','Registered users list')}>
                  <table className="account-list member-table">
                    <thead><tr>
                      <th className="member-check"><input type="checkbox" aria-label={label('이 페이지 전체 선택','Select page')}
                        checked={pageCount===memberList.items.length} ref={el=>{if(el)el.indeterminate=pageCount>0&&pageCount<memberList.items.length}}
                        onChange={e=>{
                          const ids=new Set(pickedMembers);
                          for(const m of memberList.items)if(e.target.checked)ids.add(m.id);else ids.delete(m.id);
                          pickMembers([...ids]);
                        }}/></th>
                      <th scope="col" aria-sort={memberOrder===1?'ascending':memberOrder===-1?'descending':'none'}>
                        <button type="button" className="member-sort" onClick={()=>sortMembers(memberOrder===1?-1:1)}>
                          {label('이메일','Email')}{memberOrder===1?' ↑':memberOrder===-1?' ↓':''}
                        </button>
                      </th>
                      <th scope="col">{label('팀 공간 역할','Workspace role')}</th>
                      <th scope="col">{label('상태','Status')}</th>
                      <th scope="col">{label('팀 공간·드라이브 접근','Workspace & drive access')}</th>
                      <th scope="col">{label('관리','Manage')}</th>
                    </tr></thead>
                    <tbody>{memberList.items.map(account => <AccountForm key={account.id} account={account}
                      current={memberId===account.id} inspect={()=>inspectMember(account.id)}
                      checked={pickedMembers.includes(account.id)}
                      toggle={()=>pickMembers(prev=>prev.includes(account.id)?prev.filter(id=>id!==account.id):[...prev,account.id])}
                      save={async next => {
                      await post('admin/accounts/'+next.id,{status:next.status,role:next.role,teamRole:next.teamRole??next.role,access:!!next.space_id,
                        purge:(next.teamRole??next.role) !== 'admin' && !!next.purge,
                        ...((next.rootAclEnabled || !account.space_id) && next.space_id && {drivePermissions:next.drivePermissions?.map(({storageId,read,create,update,delete:remove})=>({storageId,read,create,update,delete:remove}))??[]}),
                        ...(next.otherSpaces?.length?{additionalSpaces:next.otherSpaces.filter(space=>JSON.stringify(space)!==JSON.stringify(account.otherSpaces?.find(previous=>previous.spaceId===space.spaceId))).map(({spaceId,access,role,purge,drives})=>({spaceId,access,role,purge,drivePermissions:drives.map(({storageId,read,create,update,delete:remove})=>({storageId,read,create,update,delete:remove}))}))}:{}),
                      });
                      appliedMembers.current=++memberRequest.current;
                      await loadMembers();
                      if(next.id===user.id) await refresh();
                    }} />)}</tbody>
                  </table>
                </div> : <p className="empty-state">{memberQuery?label('검색 결과가 없습니다.','No matches.'):label('등록된 사용자가 없습니다.','No registered users.')}</p>}
                {member&&<DetailSurface modal={memberPopup} close={()=>inspectMember(undefined)} title={label('멤버 정보','Member details')}>
                  <header><DetailNavigation index={memberIndex} count={members.length} select={index=>{
                    inspectMember(members[index].id);memberList.go(Math.floor(index/memberList.size)+1);
                  }}/><IconButton label={label('닫기','Close')} onClick={()=>inspectMember(undefined)}><X/></IconButton></header>
                  <strong>{member.email}</strong>
                  <p>{locale.text(accountStatuses[member.status])}</p>
                  <p>{member.space_id?locale.text(accountRoles[member.teamRole??member.role]):label('팀 공간 없음','No team workspace')}</p>
                  <h4>{label('접근 가능한 드라이브','Accessible drives')}</h4>
                  {member.space_id&&member.drivePermissions?.some(root=>root.read)
                    ?member.drivePermissions.filter(root=>root.read).map(root=><p key={root.storageId}>{root.name}</p>)
                    :label('없음','None')}
                </DetailSurface>}
                </div>
                {memberList.controls}
              </section>
              {!!user.space_id && <UploadSettings onSaved={setUploadLimit} />}
            </section>}
          </WorkspaceSettings>}
          {rootLoading && !settingsPanel && <section className="preview-loading" data-personal={pendingStorage?.personal}>
            {designPreview && pendingStorage && <>
              <header><h1>{pendingStorage.name}</h1></header>
              <div className="preview-loading-toolbar" aria-hidden="true"><span/><span/></div>
            </>}
            <ContentSkeleton layout={pendingStorage?.layout} label={label('저장소를 여는 중…','Opening storage…')}/>
          </section>}
          <div className="drive-view" hidden={!!settingsPanel || rootLoading}>
            {showDriveHome && <DriveHome team={canSearch} key={user.id+':'+user.space_id} writable={user.role!=='viewer'} manageTeam={canManageTeam?()=>setSettings('team-storage'):undefined} connectPersonal={()=>{if(designPreview)setSettings('plugins');else browseServices('storage');}} roots={roots} personalRoots={personalHomeRoots} guide={!designPreview && <HomeServices
              accountId={user.id} eligible={user.onboarding_pending===true}
              team={canSearch} teamDrives={canSearch?roots.length:0}
              connections={personalHome?.ownerId===user.id?personalHome.connections:undefined}
              openDrive={id=>{setPersonalSettings({id,request:Date.now()});setOpenPersonalRoot(undefined);setWorkspace('plugins');setSettings(null)}}
              openAgent={()=>setSettings('mcp')} openPlugins={browseServices}/>} recentScope={user.id+':'+user.space_id} onRoot={openHomeLocation}
              onOpenRecent={(file,trigger)=>{
                recordRecentDocument(user.id+':'+user.space_id,{id:file.id,name:file.name,path:file.location,
                  size:file.size,registered_at:file.registered_at,hasThumbnail:file.hasThumbnail});
                recentPreviewTrigger.current=trigger;
                setRecentPreview(file);
              }}/>}
            {!designPreview && user.status === 'active' && (workspace === 'plugins' || workspace === 'personal' || workspace === 'storage-search')
              ? <PersonalDriveWorkspace key={user.id+':'+(openPersonalRoot?.id??'')+':'+(personalSettings?.request??'')} mode={workspace} active={!settingsPanel} accountId={user.id} onMode={setWorkspace} notice={connectionNotice} googleNotice={googleNotice} onConnections={updatePersonalRoots} handoff={personalSettings?.handoff?.account===user.id?personalSettings.handoff:undefined} initialConnected={personalSettings?.connected} initialCategory={personalSettings?.category} initialSettingsId={personalSettings?.id} initialConnection={openPersonalRoot?.connectionId} initialRoot={openPersonalRoot?.folderId} />
              : !designPreview && workspace === 'trash' && !canTrash && user.status === 'active' ?
                <PersonalTrashPage onBack={() => {setDriveHome(true);setWorkspace('files');}} />
              : folder && canSearch ? <div className="drive-browser-view" hidden={showDriveHome}><DriveConnectionLayout
              connection={workspace==='files' ? driveConnection : undefined}
              permissions={!personalConnection && <StoragePermissions read createFile={user.role !== 'viewer' && !driveConnection?.writesPaused}
                createFolder={user.role !== 'viewer'} edit={user.role !== 'viewer'} remove={user.role !== 'viewer'}/>}>{trigger => personalConnection && workspace==='files' && !driveHome
              ? <PersonalFiles key={folder.current.id+rootVisit} initial={folder} rootId={personalConnection.id} rootName={personalConnection.name}
                  onFolder={id=>void act(()=>selectRoot(id))} writable={user.role!=='viewer'} connectionTrigger={trigger}/>
              : <FileBrowser connectionTrigger={trigger} personalPreview={Boolean(personalConnection)} previewScope={scope} searchFolder={id=>{setScope(id);setWorkspace('evidence');}} key={user.id+folder.current.id+rootVisit} initial={folder} accountId={user.id} recentScope={user.id+':'+user.space_id}
              canClassify={user.role === 'admin' && !personalConnection} canPurge={user.role === 'admin' || !!user.purge}
              writable={user.role !== 'viewer'} mode={workspace as 'files' | 'keywords' | 'evidence' | 'trash'} onMode={setWorkspace} onSelectRoot={id=>void act(()=>selectRoot(id))}
              onRootChange={setBrowsedRoot} roots={roots}
              active={!settingsPanel && !showDriveHome} uploadLimit={uploadLimit} />}</DriveConnectionLayout></div>
            : !showDriveHome && <section className="welcome">
                <h1><LocalizedUiText id="ui.team-document-workspace"/></h1>
                <p>{user.status === 'pending' ? localizedUi("ui.awaiting-administrator-approval") :
                  user.status === 'suspended' ? localizedUi("ui.account-suspended") : user.space_id
                    ? label('이 팀에 활성 저장소가 없습니다.','This team has no active storage.')
                    : localizedUi("ui.document-workspace-access-is-required")}</p>
                <button onClick={() => void act(refresh)}><LocalizedUiText id="ui.refresh"/></button>
              </section>}
          </div>
          {recentPreview && showDriveHome && !settingsPanel && <div className="workspace recent-preview-host"><FilePreview key={recentPreview.id} file={recentPreview}
            accountId={user.id} writable={user.role!=='viewer'} canClassify={user.role==='admin'}
            close={closeRecentPreview} onOpenFolder={()=>openRecentFolder(recentPreview)} onRestored={version=>{
              closeRecentPreview();
              setPreviewNotice({message:`v${version}으로 복원했습니다.`});
            }}/></div>}
        </>)}
        {sessionChecked && !user && <nav className="service-links" aria-label={label('서비스 안내','Service information')}>
          <a href="/about" target="_blank" rel="noopener">{label('서비스 소개','About Cibo Drive')}</a><a href="/guide" target="_blank" rel="noopener">{label('사용 가이드','User guide')}</a><a href="/support" target="_blank" rel="noopener">{label('고객지원','Support')}</a><a href="/terms" target="_blank" rel="noopener">{label('서비스 이용약관','Terms of service')}</a><a href="/privacy" target="_blank" rel="noopener">{label('개인정보 처리방침','Privacy policy')}</a>
        </nav>}
      </main>
      <OperationToast notice={previewNotice} onDismiss={dismissPreviewNotice}/>
    </div>
    </CatalogTypes.Provider>
    </DriveTheme.Provider>
    </OperationNoticeContext.Provider>
  );
}
