'use client';
import {ModelSettings} from './model-settings';

import {MailApprovalLink} from './mail-approval';
import {GoogleApprovalLink} from './google-commit-approval';
import {ReviewLink} from './ai-history';
import { SettingSwitch } from './setting-switch';
import { MemberAutoApprovalSettings,type AutoApprovalDraft } from './member-auto-approval';
import { DrivePermissionTable,type DrivePermission } from './member-permissions';
import { LoadingImage } from './loading-image';
import { DriveLocale, LanguageSettings, useDriveLanguage } from './drive-language';
import { OperationNoticeContext, OperationToast, type OperationNotice } from './operation-toast';
import { EditButton } from './workspace-buttons';
import { ContentSkeleton } from './content-skeleton';
import { LoadingStatus } from './loading-status';
import { DriveTheme, ThemeSettings, ThemeSwitch, useDriveAppearance } from './drive-theme';
import { ArrowUpRight, X } from 'lucide-react';
import { CatalogTypes, type CatalogTypeDefinition } from './catalog-fields';
import { DocumentTypeSettings } from './document-type-settings';
import { StorageSettings, type StorageRoot } from './storage-settings';
import { NotificationCenter } from './notification-center';
import { UploadSettings } from './upload-settings';
import { BackupSettings } from './backup-settings';
import { IndexOperations, ModelUsage } from './index-operations';
import { McpConnections } from './mcp-connections';
import { ApprovalNotice, GettingStarted } from './first-use';
import { Sidebar, type WorkspaceView } from './sidebar';
import { WorkspaceSettings, type SettingsPanel } from './workspace-settings';
import { FileBrowser, type Folder, type FolderPath } from './file-browser';
import { FilePreview } from './file-preview';
import { recordRecentDocument, type AvailableRecentFile } from './recent-documents';
import { ReadingRoom } from './reading-room';
import { PersonalDriveWorkspace, type Connection } from './personal-drives';
import { api, expectTeam, post } from './drive-api';
import Script from 'next/script';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import {DriveHome,LocationSettings,AgentScopePreview,type PersonalHomeRoot} from '../design-preview/drive-workspace';
import {StoragePlugins} from '../design-preview/storage-plugins';
import {PersonalFiles} from '../design-preview/personal-files';
import {StoragePermissions} from './storage-permissions';
import {PersonalTrashPage} from './trash-page';
import {DriveConnectionLayout} from '../design-preview/location-browser';
import {designPreview,folders,locations,saved} from '../design-preview/locations';

type Role = 'admin' | 'editor' | 'viewer';
type Status = 'pending' | 'active' | 'suspended';
type OtherSpace = {spaceId:number;name:string;access:boolean;role:Role;purge:boolean;rootAclEnabled:boolean;drives:DrivePermission[]};
type Account = {
  id: string;
  email: string;
  picture?: string | null;
  role: Role;
  teamRole?:Role|null;
  service_role?: Role;
  teams?: { id: number; name: string }[];
  status: Status;
  space_id: number | null;
  master?: boolean;
  purge?: boolean;
  rootAclEnabled?: boolean;
  drivePermissions?: DrivePermission[];
  otherSpaces?: OtherSpace[];
};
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

const accountRoles = { viewer: '조회자', editor: '편집자', admin: '관리자' };
const accountStatuses = { pending: '승인 대기', active: '활성', suspended: '정지' };

function AccountForm({
  account,
  save,
}: {
  account: Account;
  save: (a: Account) => Promise<void>;
}) {
  const [a, set] = useState(account);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  function setDrivePermission(storageId:number, key:'read'|'create'|'update'|'delete', enabled:boolean) {
    set(current=>{
      const joined = !!current.space_id;
      const drivePermissions = current.drivePermissions?.map(root=>{
        const permission = joined ? root : {...root,read:false,create:false,update:false,delete:false};
        return root.storageId!==storageId ? permission : {
          ...permission,[key]:enabled,...(key==='read'&&!enabled?{create:false,update:false,delete:false}:{})
        };
      });
      return {...current,space_id:current.space_id??(key==='read'&&enabled?1:null),teamRole:key!=='read'&&enabled&&(current.teamRole??current.role)==='viewer'?'editor':current.teamRole,rootAclEnabled:true,drivePermissions};
    });
  }
  function updateOtherSpace(spaceId:number,update:(space:OtherSpace)=>OtherSpace){
    set(current=>({...current,otherSpaces:current.otherSpaces?.map(space=>space.spaceId===spaceId?update(space):space)}));
  }
  return (
    <tr>
      <th scope="row">{account.email}</th>
      <td>{account.space_id?accountRoles[account.teamRole??account.role]:'미승인'}{account.role==='admin'&&<small className="account-role-detail">서비스 운영자</small>}{account.rootAclEnabled&&<small className="account-role-detail">드라이브별 권한 적용</small>}</td>
      <td><span className="account-status" data-status={account.status}>{accountStatuses[account.status]}</span></td>
      <td>{account.space_id ? <>허용<small className="account-role-detail">{(account.drivePermissions?.filter(root=>root.read).length??0)+'개 드라이브 접근'}</small></> : '미허용'}</td>
      <td>
        {account.status==='pending' ? <button type="button" className="primary" aria-label={account.email+' 권한 편집'} onClick={()=>{
          set(account);setError('');dialog.current?.showModal();
        }}>승인 검토</button> : <EditButton label={account.email + ' 권한 편집'} onClick={() => {
          set(account);
          setError('');
          dialog.current?.showModal();
        }} />}
        <dialog className="ux-dialog operation-editor" ref={dialog} aria-labelledby={titleId}
          onCancel={event => { if (busy) event.preventDefault(); }}>
          <form onSubmit={async event => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setError('');
            try {
              await save(a);
              dialog.current?.close();
            } catch (error) {
              setError((error as Error).message);
            } finally {
              setBusy(false);
            }
          }}>
            <h3 id={titleId}>사용자 권한 편집</h3>
            <p className="account-editor-email">{a.email}</p>
            {error && <p role="alert">{error}</p>}
            <fieldset disabled={busy}>
      <label>
        상태{' '}
        <select className="form-select"
          disabled={a.master}
          value={a.status}
          onChange={(e) => set({ ...a, status: e.target.value as Status })}
        >
          <option value="pending">승인 대기</option>
          <option value="active">활성</option>
          <option value="suspended">정지</option>
        </select>
      </label>
      <label>
        계정 기본 역할{' '}
        <select className="form-select"
          disabled={a.master}
          value={a.role}
          onChange={(e) => set({ ...a, role: e.target.value as Role })}
        >
          <option value="viewer">조회자</option>
          <option value="editor">편집자</option>
          <option value="admin">관리자</option>
        </select>
        <small className="account-role-detail">계정 관리자는 서비스 운영 권한을 가집니다. 문서 접근은 각 팀 공간의 역할과 드라이브별 권한으로 결정됩니다.</small>
      </label>
      <label>팀 공간 역할
        <select className="form-select" aria-label="팀 공간 역할" value={a.teamRole??a.role} disabled={a.master}
          onChange={e=>{const teamRole=e.target.value as Role;set(current=>({...current,teamRole,rootAclEnabled:true,
            drivePermissions:teamRole==='viewer'?current.drivePermissions?.map(root=>({...root,create:false,update:false,delete:false})):current.drivePermissions}));}}>
          <option value="viewer">조회자</option><option value="editor">편집자</option><option value="admin">팀 관리자</option>
        </select>
        <small className="account-role-detail">조회자는 팀 공간의 문서 탐색·검색·원문 열람 역할입니다. 실제 접근 및 편집 가능 드라이브는 아래 권한으로 지정합니다.</small>
      </label>
      <SettingSwitch label="팀 공간 접근" description="팀 공간 이용을 승인합니다. 개별 드라이브의 접근 허용은 아래에서 선택하세요."
          checked={!!a.space_id}
          onChange={(e) => set({ ...a, space_id: e.target.checked ? 1 : null })}
      />
      {!!a.drivePermissions?.length && <section className="account-drive-permissions">
        <h4>팀 드라이브별 공간 접근 및 권한</h4>
        <p>접근 허용을 선택하면 해당 드라이브의 탐색·검색·원문 열람이 가능하며 팀 공간 접근도 승인됩니다. 관리자 역할에도 선택한 드라이브 권한 범위가 적용될 수 있습니다.</p>
        <DrivePermissionTable roots={a.drivePermissions} active={!!a.space_id} onChange={setDrivePermission}/>
      </section>}
      <SettingSwitch label="휴지통 비우기 권한"  description="휴지통에서 파일과 폴더를 영구 삭제할 수 있습니다."
        disabled={!a.space_id || (a.teamRole??a.role) === 'admin'}
        checked={!!a.space_id && ((a.teamRole??a.role) === 'admin' || !!a.purge)}
        onChange={e=>set({...a,purge:e.target.checked})}/>
      {!!a.otherSpaces?.length && <section className="account-drive-permissions">
        <h4>다른 팀 공간 권한</h4>
        {a.otherSpaces.map(space=><div className="member-policy-space" key={space.spaceId}>
          <SettingSwitch label={space.name+' 공간 접근'} description="이 팀 공간에 대한 멤버십과 접근 범위를 설정합니다."
            checked={space.access} onChange={e=>{const enabled=e.target.checked;updateOtherSpace(space.spaceId,current=>({...current,access:enabled}));}}/>
          {space.access&&<div className="member-policy-details">
            <label>{space.name} 역할 <select className="form-select" aria-label={space.name+' 역할'} value={space.role}
              onChange={e=>{const role=e.target.value as Role;updateOtherSpace(space.spaceId,current=>({...current,role,purge:role==='admin'||(role==='editor'&&current.purge),rootAclEnabled:true,
                drives:role==='viewer'?current.drives.map(root=>({...root,create:false,update:false,delete:false})):current.drives}));}}>
              <option value="viewer">조회자</option><option value="editor">편집자</option><option value="admin">팀 관리자</option>
            </select></label>
            <DrivePermissionTable roots={space.drives} allowWrites={space.role!=='viewer'}
              onChange={(storageId,key,enabled)=>updateOtherSpace(space.spaceId,current=>({...current,rootAclEnabled:true,drives:current.drives.map(root=>root.storageId!==storageId?root:
                {...root,[key]:enabled,...(key==='read'&&!enabled?{create:false,update:false,delete:false}:{})})}))}/>
            <SettingSwitch label={space.name+' 휴지통 비우기 권한'} description="삭제 권한이 있는 드라이브에서 휴지통을 비울 수 있습니다."
              checked={space.role==='admin'||space.purge} disabled={space.role!=='editor'}
              onChange={e=>{const purge=e.target.checked;updateOtherSpace(space.spaceId,current=>({...current,purge}));}}/>
          </div>}
        </div>)}
      </section>}
            </fieldset>
            <footer>
              <button type="button" disabled={busy} onClick={()=>dialog.current?.close()}>취소</button>
              <button className="primary" disabled={busy}>저장</button>
            </footer>
          </form>
        </dialog>
      </td>
    </tr>
  );
}
export default function Drive() {
  const [user, setUser] = useState<Account | null>(null);
  const [personalHome,setPersonalHome]=useState<{ownerId:string; roots:PersonalHomeRoot[]}>();
  const personalHomeRoots = personalHome?.ownerId === user?.id ? personalHome?.roots ?? [] : [];
  const [openPersonalRoot,setOpenPersonalRoot]=useState<PersonalHomeRoot>();
  const [previewNotice,setPreviewNotice]=useState<OperationNotice|null>(null);
  const dismissPreviewNotice=useCallback(()=>setPreviewNotice(null),[]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const memberApprovalDraft=useRef<AutoApprovalDraft|undefined>(undefined);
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
  const locale = useDriveLanguage();
  const {label} = locale;
  const [signingIn, setSigningIn] = useState(false);
  const signInDialog = useRef<HTMLDialogElement>(null);
  const [clientId, setClientId] = useState('');
  const [loginError, setLoginError] = useState(false);
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceView>('files');
  const [googleNotice,setGoogleNotice]=useState(false);
  const [connectionNotice, setConnectionNotice] = useState<'connected' | 'connected-write' | 'denied' | 'failed' | null>(null);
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
    if (outcome === 'connected' || outcome === 'connected-write' || outcome === 'denied' || outcome === 'failed') {
      setGoogleNotice(url.searchParams.get('driveProvider')==='google');
      url.searchParams.delete('driveProvider');
      setConnectionNotice(outcome);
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
    setPersonalHome({ownerId:personalOwner, roots:connections.flatMap(connection => connection.roots.map(root => ({
      id:connection.id + ':' + root.id, connectionId:connection.id, folderId:root.id, provider:connection.provider, name:(connection.provider==='mybox'?'MYBOX · ':connection.provider==='google'?'Google Drive · ':'OneDrive · ') + root.name,
    })))});
  }, [personalOwner]);
  useEffect(() => {
    if (designPreview || !personalOwner || user.status !== 'active' || workspace !== 'files') return;
    const controller = new AbortController();
    const signal = controller.signal;
    void api('personal-drives',{signal}).then((catalog:{connections:Connection[]}) => {
      if (!signal.aborted) updatePersonalRoots(catalog.connections);
    }).catch(() => { if (!signal.aborted) updatePersonalRoots([]); });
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
  useEffect(()=>{
    if(!canManage||designPreview){setPendingMemberCount(0);return;}
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function poll(){
      try{
        const {count}:{count:number}=await api('admin/accounts/pending-count',{signal:controller.signal});
        if(controller.signal.aborted) return;
        setPendingMemberCount(count);
        if(settingsPanel==='accounts'){
          const members:Account[]=await api('admin/accounts',{signal:controller.signal});
          if(!controller.signal.aborted) setAccounts(members);
        }
      }catch{/* Keep the last observed count while the service is temporarily unavailable. */}
      finally{if(!controller.signal.aborted) timer=setTimeout(poll,30_000);}
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[canManage,designPreview,user?.id,settingsPanel]);
  const showDriveHome = driveHome && workspace === 'files' && user?.status === 'active' &&
    (typeof window === 'undefined' || !new URLSearchParams(window.location.search).has('file'));
  const [oauthRequest, setOAuthRequest] = useState<Record<
    string,
    string
  > | null>(null);
  const knowledgeConnection = oauthRequest?.client_id === 'cibo-knowledge';
  const wantsWrite = oauthRequest?.scope?.split(' ').includes('documents:write') ?? false;
  const wantsTrash = oauthRequest?.scope?.split(' ').includes('documents:trash') ?? false;
  const [approveTrash,setApproveTrash] = useState(false);
  const wantsEdit = oauthRequest?.scope?.split(' ').includes('documents:edit') ?? false;
  const [approveEdit,setApproveEdit] = useState(false);
  const [approveOriginals,setApproveOriginals] = useState(false);
  const [approveWrite,setApproveWrite] = useState(false);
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
  async function refresh(refreshAccounts = false) {
    const request = ++navigationRequest.current;
    const me: Account = await api('me');
    if (request !== navigationRequest.current) return;
    const teamChanged = loadedTeam.current !== me.space_id;
    loadedTeam.current = me.space_id;
    expectTeam(me.space_id);
    setUser(me);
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
    if (refreshAccounts && me.status === 'active' && (me.service_role ?? me.role) === 'admin') {
      const updatedAccounts = await api('admin/accounts');
      if (request === navigationRequest.current) {setAccounts(updatedAccounts);setPendingMemberCount(updatedAccounts.filter((a:Account)=>a.status==='pending').length);}
    }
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
          await post('login', { credential });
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
  const approvalPending = sessionChecked && user?.status === 'pending';
  async function logout() {
    await post('logout', {});
    navigationRequest.current++;setRootLoading(false);setRoots([]);setBrowsedRoot(undefined);setUser(null);
    setFolder(null);setAccounts([]);memberApprovalDraft.current=undefined;setUploadLimit(undefined);
    setWorkspace('files');setSettings(null);setConnectionNotice(null);setPersonalHome(undefined);
    setOpenPersonalRoot(undefined);setPreviewNotice(null);
  }
  return (
    <DriveLocale.Provider value={locale}>
    <OperationNoticeContext.Provider value={setPreviewNotice}>
    <DriveTheme.Provider value={theme}>
    <CatalogTypes.Provider value={canSearch || canManage ? catalogTypes : []}>
    <div data-appearance={theme.appearance} style={theme.style} className={(!sessionChecked || (user && readingQuery && !approvalPending) ? 'shell reading-shell' : approvalPending ? 'shell approval-shell' : user ? 'shell drive-shell' : 'shell landing-shell') + ' design-preview-shell'}>
      {sessionChecked && (!user || readingQuery || approvalPending) && <header className="drive-masthead">
        <span className="product-wordmark"><LoadingImage src="/icon.png" alt="" width="24" height="24"/>Cibo <b>Drive</b></span>
        {sessionChecked && (!user || approvalPending) && <div className="approval-masthead-actions"><ThemeSwitch />{approvalPending&&<button type="button" onClick={()=>void act(logout)}>{label('로그아웃','Sign out')}</button>}</div>}
      </header>}
      {sessionChecked && user && !readingQuery && !approvalPending && <Sidebar user={user} view={settingsPanel==='plugins' ? 'plugins' : settingsPanel ? 'settings' : workspace}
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
        onPlugins={() => { if(designPreview) setSettings('plugins'); else {setOpenPersonalRoot(undefined);setWorkspace('plugins');setSettings(null);} }}
        onSettings={() => setSettings('profile')}
        onLogout={() => void act(logout)} />}
      <main className="design-preview-main">
      {user?.space_id&&<ReviewLink/>}
      {user?.status==='active'&&!designPreview&&<MailApprovalLink key={user.id+':'+user.space_id}/>}
      {user?.status==='active'&&!designPreview&&<GoogleApprovalLink key={user.id}/>}
        {sessionChecked && !readingQuery && canManage && user &&
          <NotificationCenter key={user.id} accountId={user.id} pendingCount={pendingMemberCount} visible={!settingsPanel}
            onOpenBackup={()=>setSettings('backup')}
            onOpenMembers={()=>{setSettings('accounts');void act(async()=>setAccounts(await api('admin/accounts')));}}/>}

        {sessionChecked && process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true' &&
          <p role="note" style={{margin:'8px 16px'}}>디자인 프리뷰 · 샘플 워크스페이스</p>}
        {message && <p role="alert">{message}</p>}
        {!sessionChecked && <section className="session-landing" aria-label="Cibo Drive 시작">
          <LoadingStatus>{readingQuery ? label('전용 뷰어를 여는 중…','Opening document reader…') : label('세션을 확인하는 중…','Checking session…')}</LoadingStatus>
        </section>}
        {sessionChecked && !user && (
          <section className="drive-landing">
            <LoadingImage src="/icon.png" alt="" className="landing-logo" width="100" height="100"/>
            <h1>Cibo Drive</h1>
            <p>{label('팀 문서를 한곳에 보관하고,','Store team documents in one place and')}<br/>{label('질문으로 원문의 페이지까지 찾아보세요.','find the original pages by asking a question.')}</p>
            <button className="landing-login" onClick={() => setSigningIn(true)}>{label('로그인','Sign in')}</button>
            <a href="/about">{label('Cibo Drive에 대해 알아보기','About Cibo Drive')} <ArrowUpRight size={16}/></a>
            {signingIn && <Script
              src="https://accounts.google.com/gsi/client"
              onReady={() => { setLoginError(false); setReady(true); }}
              onError={() => setLoginError(true)}
            />}
            {signingIn && <dialog className="login-dialog" ref={signInDialog} aria-labelledby="login-title"
              onClose={() => setSigningIn(false)}>
              <header><h2 id="login-title">Cibo Drive 로그인</h2>
                <button aria-label="닫기" onClick={() => signInDialog.current?.close()}><X size={18}/></button></header>
              <p>{!clientId ? 'Google 로그인 설정을 확인해 주세요.' : loginError ? 'Google 로그인 화면을 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.' : !ready ? 'Google 로그인을 불러오는 중…' : '팀 공간에 등록할 Google 계정을 선택하세요.'}</p>
              <div ref={login} />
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
            <p role="alert">문서 공간 접근 권한이 필요합니다.</p>
        ) : user && oauthRequest ? (
          <section className="welcome">
            <h1>{({'cibo-chatgpt':'ChatGPT','cibo-knowledge':'Cibo Knowledge','cibo-claude':'Claude','cibo-gemini':'Gemini CLI','cibo-codex':'Codex'} as Record<string,string>)[oauthRequest.client_id] || 'MCP 앱'} {wantsWrite ? '읽기 및 쓰기' : '읽기'} 권한 승인</h1>
            <p>
              {user.email} 계정의 {user.teams?.find(team=>team.id===user.space_id)?.name ?? '팀 문서 공간'} 검색과 본문 읽기를
              허용합니다.
            </p>
            <p>
              승인 후 돌아갈 주소는 <code>{oauthRequest.redirect_uri}</code>입니다.
              연결은 MCP 연결 화면에서 해제할 수 있습니다.
            </p>
             {knowledgeConnection ? <p>Cibo Knowledge는 파일명 검색, 본문 검색 및 텍스트 읽기 권한만 사용합니다.</p> : <label><input type="checkbox" checked={approveOriginals} onChange={e => setApproveOriginals(e.target.checked)} />팀 문서의 원본 파일 다운로드 허용 (모든 형식)</label>}
             {wantsTrash && <label><input type="checkbox" checked={approveTrash} onChange={e => setApproveTrash(e.target.checked)} disabled={user.role === 'viewer'} />파일과 폴더의 휴지통 이동 및 복원을 허용합니다.</label>}
             {wantsEdit && <label><input type="checkbox" checked={approveEdit} onChange={e => setApproveEdit(e.target.checked)} disabled={user.role === 'viewer'} />기존 파일·폴더의 이름 변경과 이동, 파일 원본 교체를 허용합니다.</label>}
             {wantsWrite && <label><input type="checkbox" checked={approveWrite} onChange={e => setApproveWrite(e.target.checked)} disabled={user.role === 'viewer'} />이 앱의 폴더 생성과 파일 업로드를 허용합니다.</label>}
            <div className="space-tools">
              {[true, false].map((approve) => (
                <button
                  key={String(approve)}
                  className={approve ? 'primary' : undefined}
                  disabled={
                    approving ||
                    (approve && (user.status !== 'active' || !user.space_id || (wantsTrash && !approveTrash) || (wantsEdit && !approveEdit) || (wantsWrite && (!approveWrite || user.role === 'viewer'))))
                  }
                  onClick={() =>
                    void act(async () => {
                      setApproving(true);
                      try {
                        const { redirect } = await post('oauth/approve', {
                          ...oauthRequest,
                          approve, approveOriginals: !knowledgeConnection && approveOriginals, approveWrite, approveEdit, approveTrash, spaceId:user.space_id,
                        });
                        location.replace(redirect);
                      } finally {
                        setApproving(false);
                      }
                    })
                  }
                >
                  {approve ? (wantsWrite ? '읽기 및 쓰기 승인' : '읽기 권한 승인') : '거부'}
                </button>
              ))}
            </div>
          </section>
        ) : user && <>
          {settingsPanel === 'plugins' && <StoragePlugins onOpen={id=>void act(()=>selectRoot(id))} onChange={refreshRoots}/>}
          {settingsPanel && settingsPanel !== 'plugins' && <WorkspaceSettings panel={settingsPanel} available={canOpenSetting} pendingCount={pendingMemberCount}
            onSelect={panel => {
              setSettings(panel);
              if (panel === 'accounts' && canManage) {
                void act(async () => setAccounts(await api('admin/accounts')));
              }
            }} onClose={() => setSettings(null)}>
            {settingsPanel === 'profile' && <section className="admin profile-settings">
              <h2>{label('계정','Account')}</h2>
              <dl><dt>{label('이메일','Email')}</dt><dd>{user.email}</dd>
                <dt>{label('역할','Role')}</dt><dd>{{admin:label('관리자','Administrator'),editor:label('편집자','Editor'),viewer:label('조회자','Viewer')}[user.role]}</dd>
                <dt>{label('상태','Status')}</dt><dd>{{active:label('활성','Active'),pending:label('승인 대기','Pending approval'),suspended:label('정지','Suspended')}[user.status]}</dd>
                <dt>{label('공간 접근','Workspace access')}</dt><dd>{user.space_id?label('허용','Granted'):label('권한 없음','Unavailable')}</dd></dl>
            </section>}
            {settingsPanel === 'theme' && <ThemeSettings />}
            {settingsPanel === 'language' && <LanguageSettings />}
            {settingsPanel === 'mcp' && designPreview && <AgentScopePreview/>}
            {settingsPanel === 'mcp' && <McpConnections key={user.space_id} canIssue={canSearch} spaceId={user.space_id} />}
            {settingsPanel === 'storage' && (designPreview ? <LocationSettings personal={false} changed={refreshRoots}/> : <StorageSettings onRootsChanged={refreshRoots} />)}
            {settingsPanel === 'team-storage' && (designPreview ? <LocationSettings personal={false} changed={refreshRoots}/> : <StorageSettings team onRootsChanged={refreshRoots} />)}
            {settingsPanel === 'backup' && <BackupSettings />}
            {settingsPanel === 'indexing' && <IndexOperations key={user.space_id+':'+canViewIndex} canRetry={canViewIndex} />}
            {settingsPanel === 'usage' && <ModelUsage key={user.space_id}/>}
            {settingsPanel === 'models' && <ModelSettings/>}
            {settingsPanel === 'document-types' && <DocumentTypeSettings onSaved={setCatalogTypes} />}
            {settingsPanel === 'accounts' && <section className="admin account-settings">
              <h2>{label('멤버 관리','Member management')}</h2>
              <MemberAutoApprovalSettings accountId={user.id} draftRef={memberApprovalDraft}/>
              <section className="operation-block">
                <header><h3>{label('등록된 멤버','Registered members')} · {accounts.filter(a=>a.status==='pending').length}명 승인 대기</h3><button type="button" onClick={()=>void act(async()=>setAccounts(await api('admin/accounts')))}>새로고침</button></header>
                {accounts.length ? <div className="account-list-scroll" tabIndex={0} aria-label={label('등록된 사용자 목록','Registered users list')}>
                  <table className="account-list">
                    <thead><tr>
                      <th scope="col">{label('이메일','Email')}</th>
                      <th scope="col">{label('팀 공간 역할','Workspace role')}</th>
                      <th scope="col">{label('상태','Status')}</th>
                      <th scope="col">{label('팀 공간·드라이브 접근','Workspace & drive access')}</th>
                      <th scope="col">{label('관리','Manage')}</th>
                    </tr></thead>
                    <tbody>{[...accounts].sort((a,b)=>Number(b.status==='pending')-Number(a.status==='pending')).map(account => <AccountForm key={account.id} account={account} save={async next => {
                      await post('admin/accounts/'+next.id,{status:next.status,role:next.role,teamRole:next.teamRole??next.role,access:!!next.space_id,
                        purge:(next.teamRole??next.role) !== 'admin' && !!next.purge,
                        ...((next.rootAclEnabled || !account.space_id) && next.space_id && {drivePermissions:next.drivePermissions?.map(({storageId,read,create,update,delete:remove})=>({storageId,read,create,update,delete:remove}))??[]}),
                        ...(next.otherSpaces?.length?{additionalSpaces:next.otherSpaces.filter(space=>JSON.stringify(space)!==JSON.stringify(account.otherSpaces?.find(previous=>previous.spaceId===space.spaceId))).map(({spaceId,access,role,purge,drives})=>({spaceId,access,role,purge,drivePermissions:drives.map(({storageId,read,create,update,delete:remove})=>({storageId,read,create,update,delete:remove}))}))}:{}),
                      });
                      await refresh(true);
                    }} />)}</tbody>
                  </table>
                </div> : <p>{label('등록된 사용자가 없습니다.','No registered users.')}</p>}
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
            {showDriveHome && <DriveHome key={user.id+':'+user.space_id} writable={user.role!=='viewer'} manageTeam={canManageTeam?()=>setSettings('team-storage'):undefined} connectPersonal={()=>{if(designPreview)setSettings('plugins');else setWorkspace('plugins');}} roots={roots} personalRoots={personalHomeRoots} guide={!designPreview && <GettingStarted key={user.id} accountId={user.id} hasTeam={canSearch} openTeam={canSearch&&roots.length?()=>openHomeLocation(roots[0].id):undefined} openAgent={()=>setSettings('mcp')} openPlugins={()=>{setOpenPersonalRoot(undefined);setWorkspace('plugins');setSettings(null);}}/>} recentScope={user.id+':'+user.space_id} onRoot={openHomeLocation}
              onOpenRecent={(file,trigger)=>{
                recordRecentDocument(user.id+':'+user.space_id,{id:file.id,name:file.name,path:file.location,
                  size:file.size,registered_at:file.registered_at,hasThumbnail:file.hasThumbnail});
                recentPreviewTrigger.current=trigger;
                setRecentPreview(file);
              }}/>}
            {!designPreview && user.status === 'active' && (workspace === 'plugins' || workspace === 'personal' || workspace === 'storage-search')
              ? <PersonalDriveWorkspace key={user.id+':'+(openPersonalRoot?.id??'')} mode={workspace} active={!settingsPanel} accountId={user.id} hasTeam={canSearch} onMode={setWorkspace} notice={connectionNotice} googleNotice={googleNotice} onConnections={updatePersonalRoots} initialConnection={openPersonalRoot?.connectionId} initialRoot={openPersonalRoot?.folderId} />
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
                <h1>팀 문서 공간</h1>
                <p>{user.status === 'pending' ? '관리자 승인을 기다리고 있습니다.' :
                  user.status === 'suspended' ? '정지된 계정입니다.' : user.space_id
                    ? label('이 팀에 활성 저장소가 없습니다.','This team has no active storage.')
                    : '문서 공간 접근 권한이 필요합니다.'}</p>
                <button onClick={() => void act(refresh)}>새로고침</button>
              </section>}
          </div>
          {recentPreview && showDriveHome && !settingsPanel && <div className="workspace recent-preview-host"><FilePreview key={recentPreview.id} file={recentPreview}
            accountId={user.id} writable={user.role!=='viewer'} canClassify={user.role==='admin'}
            close={closeRecentPreview} onOpenFolder={()=>openRecentFolder(recentPreview)} onRestored={version=>{
              closeRecentPreview();
              setPreviewNotice({message:`v${version}으로 복원했습니다.`});
            }}/></div>}
        </>)}
        {sessionChecked && !user && <nav className="service-links" aria-label="서비스 안내">
          <a href="/about" target="_blank" rel="noopener">서비스 소개</a><a href="/terms" target="_blank" rel="noopener">서비스 이용약관</a><a href="/privacy" target="_blank" rel="noopener">개인정보 처리방침</a>
        </nav>}
      </main>
      <OperationToast notice={previewNotice} onDismiss={dismissPreviewNotice}/>
    </div>
    </CatalogTypes.Provider>
    </DriveTheme.Provider>
    </OperationNoticeContext.Provider>
    </DriveLocale.Provider>
  );
}
