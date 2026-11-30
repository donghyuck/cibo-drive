'use client';

import { Layers3 } from 'lucide-react';
import { BackupAlert } from './backup-alert';
import { BackupSettings } from './backup-settings';
import { IndexOperations } from './index-operations';
import { McpConnections } from './mcp-connections';
import { Sidebar } from './sidebar';
import { FileBrowser, type Folder } from './file-browser';
import { api, post } from './drive-api';
import Script from 'next/script';
import { useEffect, useRef, useState } from 'react';

type Role = 'admin' | 'editor' | 'viewer';
type Status = 'pending' | 'active' | 'suspended';
type Account = {
  id: string;
  email: string;
  role: Role;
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
        <select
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
        <select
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
  const [clientId, setClientId] = useState('');
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState('');
  const [view, setView] = useState<'files' | 'accounts' | 'mcp' | 'indexing' | 'backup'>(
    'files',
  );
  const canViewIndex =
    user?.role === 'admin' &&
    user.status === 'active' &&
    Boolean(user.space_id);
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
  const [homeKey, setHomeKey] = useState(0);
  const login = useRef<HTMLDivElement>(null);
  async function refresh() {
    const me: Account = await api('me');
    setUser(me);
    setFolder(
      me.status === 'active' && me.space_id ? await api('folder') : null,
    );
    setAccounts(
      me.status === 'active' && me.role === 'admin'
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
  useEffect(() => {
    void act(async () => {
      const config = await api('config');
      setClientId(config.clientId);
      if (!config.clientId) setMessage('Google 로그인 설정이 필요합니다.');
      try {
        await refresh();
      } catch (e) {
        if ((e as { status: number }).status !== 401) throw e;
      }
    });
  }, []);
  useEffect(() => {
    if (user || !clientId || !ready || !login.current || !window.google) return;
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
      size: 'large',
    });
  }, [clientId, ready, user]);
  return (
    <div className="shell">
      <Sidebar
        user={user}
        view={view}
        canManage={accounts.length > 0}
        canViewIndex={canViewIndex}
        onBackup={() => setView('backup')}
        onIndex={() => setView('indexing')}
        onFiles={() =>
          void act(async () => {
            await refresh();
            setHomeKey((k) => k + 1);
            setView('files');
          })
        }
        onMcp={() => setView('mcp')}
        onManage={() => {
          setView('accounts');
          void act(refresh);
        }}
        onLogout={() =>
          void act(async () => {
            await post('logout', {});
            setUser(null);
            setFolder(null);
            setAccounts([]);
            setView('files');
          })
        }
      />
      <main>
        {user?.role === 'admin' && user.status === 'active' && <BackupAlert onOpen={() => setView('backup')} />}
        {message && <p role="alert">{message}</p>}
        {!user && (
          <section className="welcome">
            <span className="brand-mark">
              <Layers3 />
            </span>
            <h1>팀 문서 공간</h1>
            <p>Google 계정으로 로그인하세요.</p>
            <Script
              src="https://accounts.google.com/gsi/client"
              onReady={() => setReady(true)}
              onError={() =>
                setMessage('Google 로그인 화면을 불러올 수 없습니다.')
              }
            />
            <div ref={login} />
          </section>
        )}
        {user && oauthRequest ? (
          <section className="welcome">
            <h1>{({'cibo-chatgpt':'ChatGPT','cibo-claude':'Claude','cibo-gemini':'Gemini CLI','cibo-codex':'Codex'} as Record<string,string>)[oauthRequest.client_id] || 'MCP 앱'} {wantsWrite ? '읽기 및 쓰기' : '읽기'} 권한 승인</h1>
            <p>
              {user.email} 계정이 접근할 수 있는 문서 공간의 검색과 본문 읽기를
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
                          approve, approveWrite, approveEdit, approveTrash,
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
        ) : user && view === 'mcp' ? (
          <McpConnections
            canIssue={user.status === 'active' && Boolean(user.space_id)}
          />
        ) : accounts.length > 0 && view === 'backup' ? (
          <BackupSettings />
        ) : canViewIndex && view === 'indexing' ? (
          <IndexOperations />
        ) : user && view === 'accounts' && accounts.length > 0 ? (
          <section className="admin">
            <h1>계정 관리</h1>
            {accounts.map((a) => (
              <AccountForm
                key={JSON.stringify([
                  a.id,
                  a.email,
                  a.status,
                  a.role,
                  a.space_id,
                  a.master,
                  a.purge,
                ])}
                account={a}
                save={(next) =>
                  act(async () => {
                    await post('admin/accounts/' + next.id, {
                      status: next.status,
                      role: next.role,
                      access: !!next.space_id,
                      purge: next.role !== 'admin' && !!next.purge,
                    });
                    await refresh();
                  })
                }
              />
            ))}
          </section>
        ) : (
          user &&
          (folder ? (
            <FileBrowser
              key={homeKey}
              initial={folder}
              canPurge={user.role === 'admin' || !!user.purge}
              writable={user.role !== 'viewer'}
            />
          ) : (
            <section className="welcome">
              <h1>팀 문서 공간</h1>
              <p>
                {user.status === 'pending'
                  ? '관리자 승인을 기다리고 있습니다.'
                  : user.status === 'suspended'
                    ? '정지된 계정입니다.'
                    : '문서 공간 접근 권한이 필요합니다.'}
              </p>
              <button onClick={() => void act(refresh)}>새로고침</button>
            </section>
          ))
        )}
        <nav className="service-links" aria-label="서비스 안내">
          <a href="/about">서비스 소개</a><a href="/terms">서비스 이용약관</a><a href="/privacy">개인정보 처리방침</a>
        </nav>
      </main>
    </div>
  );
}
