'use client';

import { DriveLocale, LanguageSettings, useDriveLanguage } from './drive-language';
import { ContentSkeleton } from './content-skeleton';
import { DriveTheme, ThemeSettings, ThemeSwitch, useDriveAppearance } from './drive-theme';
import { ArrowUpRight, X } from 'lucide-react';
import { CatalogTypes, type CatalogTypeDefinition } from './catalog-fields';
import { DocumentTypeSettings } from './document-type-settings';
import { StorageSettings, EmbeddingKeySettings, type StorageRoot } from './storage-settings';
import { BackupAlert } from './backup-alert';
import { UploadSettings } from './upload-settings';
import { BackupSettings } from './backup-settings';
import { IndexOperations } from './index-operations';
import { McpConnections } from './mcp-connections';
import { Sidebar, type WorkspaceView } from './sidebar';
import { WorkspaceSettings, type SettingsPanel } from './workspace-settings';
import { FileBrowser, type Folder } from './file-browser';
import { ReadingRoom } from './reading-room';
import { PersonalDriveWorkspace } from './personal-drives';
import { api, expectTeam, post } from './drive-api';
import Script from 'next/script';
import { useEffect, useRef, useState } from 'react';

type Role = 'admin' | 'editor' | 'viewer';
type Status = 'pending' | 'active' | 'suspended';
type Account = {
  id: string;
  email: string;
  picture?: string | null;
  role: Role;
  service_role?: Role;
  teams?: { id: number; name: string }[];
  status: Status;
  space_id: number | null;
  master?: boolean;
  purge?: boolean;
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

function AccountForm({
  account,
  save,
}: {
  account: Account;
  save: (a: Account) => Promise<void>;
}) {
  const [a, set] = useState(account);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save(a);
      }}
    >
      <strong>{a.email}</strong>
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
        역할{' '}
        <select className="form-select"
          disabled={a.master}
          value={a.role}
          onChange={(e) => set({ ...a, role: e.target.value as Role })}
        >
          <option value="viewer">조회</option>
          <option value="editor">편집</option>
          <option value="admin">관리자</option>
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={!!a.space_id}
          onChange={(e) => set({ ...a, space_id: e.target.checked ? 1 : null })}
        />{' '}
        공간 접근
      </label>
      <label><input type="checkbox" disabled={!a.space_id || a.role === 'admin'}
        checked={!!a.space_id && (a.role === 'admin' || !!a.purge)}
        onChange={e=>set({...a,purge:e.target.checked})}/> 휴지통 비우기 권한</label>
      <button>저장</button>
    </form>
  );
}
export default function Drive() {
  const [user, setUser] = useState<Account | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [folder, setFolder] = useState<Folder | null>(null);
  const [roots, setRoots] = useState<StorageRoot[]>([]);
  const [rootVisit, setRootVisit] = useState(0);
  const [browsedRoot, setBrowsedRoot] = useState<string>();
  const navigationRequest = useRef(0);
  const [rootLoading, setRootLoading] = useState(false);
  const [switchingTeam, setSwitchingTeam] = useState(false);
  const loadedTeam = useRef<number | null>(null);
  async function refreshRoots() {
    if (canSearch) setRoots(await api('storage-roots'));
  }
  async function selectRoot(id: string) {
    const request = ++navigationRequest.current;
    setRootLoading(true);
    setSettings(null);
    setWorkspace('files');
    try {
      const next = await api('folder?id=' + encodeURIComponent(id));
      if (request !== navigationRequest.current) return;
      const url = new URL(location.href);
      if (url.searchParams.has('file')) history.replaceState(null, '', url.pathname);
      setFolder(next);
      setBrowsedRoot(next.current.id);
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
  const [connectionNotice, setConnectionNotice] = useState<'connected' | 'denied' | 'failed' | null>(null);
  useEffect(() => {
    const url = new URL(location.href);
    const outcome = url.searchParams.get('personalDrive');
    if (outcome === 'connected' || outcome === 'denied' || outcome === 'failed') {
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
  const canOpenSetting = (key:SettingsPanel) => key === 'team-storage' || key === 'team-indexing' ? canManageTeam
    : key === 'indexing' ? canViewIndex
    : key === 'accounts' || key === 'backup' || key === 'storage' || key === 'document-types' ? canManage : Boolean(user);
  const settingsPanel = settings && canOpenSetting(settings) ? settings : settings ? 'profile' : null;
  const [oauthRequest, setOAuthRequest] = useState<Record<
    string,
    string
  > | null>(null);
  const wantsWrite = oauthRequest?.scope?.split(' ').includes('documents:write') ?? false;
  const wantsTrash = oauthRequest?.scope?.split(' ').includes('documents:trash') ?? false;
  const [approveTrash,setApproveTrash] = useState(false);
  const wantsEdit = oauthRequest?.scope?.split(' ').includes('documents:edit') ?? false;
  const [approveEdit,setApproveEdit] = useState(false);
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
  async function refresh() {
    const request = ++navigationRequest.current;
    const me: Account = await api('me');
    if (request !== navigationRequest.current) return;
    const teamChanged = loadedTeam.current !== me.space_id;
    loadedTeam.current = me.space_id;
    expectTeam(me.space_id);
    setUser(me);
    if (teamChanged) {
      setRoots([]);
      setFolder(null);
      setBrowsedRoot(undefined);
      setUploadLimit(undefined);
    }
    if (new URLSearchParams(location.search).get('read') === '1') return;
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
    setAccounts(
      me.status === 'active' && (me.service_role ?? me.role) === 'admin'
        ? await api('admin/accounts')
        : [],
    );
  }
  async function act(fn: () => Promise<void>) {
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
  return (
    <DriveLocale.Provider value={locale}>
    <DriveTheme.Provider value={theme}>
    <CatalogTypes.Provider value={canSearch || canManage ? catalogTypes : []}>
    <div data-appearance={theme.appearance} style={theme.style} className={!sessionChecked || (user && readingQuery) ? 'shell reading-shell' : user ? 'shell drive-shell' : 'shell landing-shell'}>
      {(!user || readingQuery) && <header className="drive-masthead">
        <span className="product-wordmark"><img src="/icon.png" alt="" width="24" height="24"/>Cibo <b>Drive</b></span>
        {sessionChecked && !user && <ThemeSwitch />}
      </header>}
      {sessionChecked && user && !readingQuery && <Sidebar user={user} view={settingsPanel ? 'settings' : workspace}
        roots={canSearch ? roots : []} currentRoot={browsedRoot} onRoot={id=>void act(()=>selectRoot(id))}
        canSearch={canSearch} canTrash={canTrash} canUsePersonal={user.status === 'active'}
        switchingTeam={switchingTeam} onTeam={id=>void switchTeam(id)}
        onNavigate={next => {
          navigationRequest.current++;
          setRootLoading(false);
          if (next === 'files') void act(refresh);
          setWorkspace(next);
          setSettings(null);
        }}
        onSettings={() => setSettings('profile')}
        onLogout={() => void act(async () => {
          await post('logout', {});
          navigationRequest.current++;setRootLoading(false);setRoots([]);setBrowsedRoot(undefined);setUser(null);
          setFolder(null);
          setAccounts([]);
          setUploadLimit(undefined);
          setWorkspace('files');
          setSettings(null);
          setConnectionNotice(null);
        })} />}
      <main>
        {sessionChecked && !readingQuery && canManage && <BackupAlert onOpen={() => setSettings('backup')} />}
        {message && <p role="alert">{message}</p>}
        {!sessionChecked && <section className="session-landing" aria-label="Cibo Drive 시작">
          <ContentSkeleton layout="session" label={readingQuery ? label('전용 뷰어를 여는 중…','Opening document reader…') : label('세션을 확인하는 중…','Checking session…')} />
        </section>}
        {sessionChecked && !user && (
          <section className="drive-landing">
            <img src="/icon.png" alt="" className="landing-logo" width="100" height="100"/>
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
        {sessionChecked && (user && readingQuery ? (
          user.status === 'active' && user.space_id ? <ReadingRoom query={readingQuery} accountId={user.id}/> :
            <p role="alert">문서 공간 접근 권한이 필요합니다.</p>
        ) : user && oauthRequest ? (
          <section className="welcome">
            <h1>{({'cibo-chatgpt':'ChatGPT','cibo-claude':'Claude','cibo-gemini':'Gemini CLI','cibo-codex':'Codex'} as Record<string,string>)[oauthRequest.client_id] || 'MCP 앱'} {wantsWrite ? '읽기 및 쓰기' : '읽기'} 권한 승인</h1>
            <p>
              {user.email} 계정의 {user.teams?.find(team=>team.id===user.space_id)?.name ?? '팀 문서 공간'} 검색과 본문 읽기를
              허용합니다.
            </p>
            <p>
              승인 후 돌아갈 주소는 <code>{oauthRequest.redirect_uri}</code>입니다.
              연결은 MCP 연결 화면에서 해제할 수 있습니다.
            </p>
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
                          approve, approveWrite, approveEdit, approveTrash, spaceId:user.space_id,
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
          {settingsPanel && <WorkspaceSettings panel={settingsPanel} available={canOpenSetting}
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
            {settingsPanel === 'mcp' && <McpConnections canIssue={canSearch} spaceId={user.space_id} />}
            {settingsPanel === 'storage' && <StorageSettings onRootsChanged={refreshRoots} />}
            {settingsPanel === 'team-storage' && <StorageSettings team onRootsChanged={refreshRoots} />}
            {settingsPanel === 'backup' && <BackupSettings />}
            {settingsPanel === 'indexing' && <><IndexOperations /><EmbeddingKeySettings /></>}
            {settingsPanel === 'team-indexing' && <IndexOperations key={user.space_id} team />}
            {settingsPanel === 'document-types' && <DocumentTypeSettings onSaved={setCatalogTypes} />}
            {settingsPanel === 'accounts' && <section className="admin account-settings">
              <h2>계정과 접근</h2>
              {!!user.space_id && <UploadSettings onSaved={setUploadLimit} />}
              {accounts.map(a => <AccountForm key={JSON.stringify(a)} account={a} save={next => act(async () => {
                await post('admin/accounts/'+next.id,{status:next.status,role:next.role,access:!!next.space_id,
                  purge:next.role !== 'admin' && !!next.purge});
                await refresh();
              })} />)}
            </section>}
          </WorkspaceSettings>}
          {rootLoading && !settingsPanel && <p role="status">{label('저장소를 여는 중…','Opening storage…')}</p>}
          <div className="drive-view" hidden={!!settingsPanel || rootLoading}>
            {user.status === 'active' && (workspace === 'plugins' || workspace === 'personal' || workspace === 'storage-search')
              ? <PersonalDriveWorkspace key={user.id} mode={workspace} onMode={setWorkspace} notice={connectionNotice} />
              : folder && canSearch ? <FileBrowser key={user.id+folder.current.id+rootVisit} initial={folder} accountId={user.id}
              canClassify={user.role === 'admin'} canPurge={user.role === 'admin' || !!user.purge}
              writable={user.role !== 'viewer'} mode={workspace} onMode={setWorkspace} onRootChange={setBrowsedRoot} roots={roots}
              active={!settingsPanel} uploadLimit={uploadLimit} />
            : <section className="welcome">
                <h1>팀 문서 공간</h1>
                <p>{user.status === 'pending' ? '관리자 승인을 기다리고 있습니다.' :
                  user.status === 'suspended' ? '정지된 계정입니다.' : user.space_id
                    ? label('이 팀에 활성 저장소가 없습니다.','This team has no active storage.')
                    : '문서 공간 접근 권한이 필요합니다.'}</p>
                <button onClick={() => void act(refresh)}>새로고침</button>
              </section>}
          </div>
        </>)}
        {sessionChecked && !user && <nav className="service-links" aria-label="서비스 안내">
          <a href="/about" target="_blank" rel="noopener">서비스 소개</a><a href="/terms" target="_blank" rel="noopener">서비스 이용약관</a><a href="/privacy" target="_blank" rel="noopener">개인정보 처리방침</a>
        </nav>}
      </main>
    </div>
    </CatalogTypes.Provider>
    </DriveTheme.Provider>
    </DriveLocale.Provider>
  );
}
