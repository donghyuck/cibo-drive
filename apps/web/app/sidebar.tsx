import { ThemeSwitch } from './drive-theme';
import { useEffect, useRef, useState } from 'react';
import {
  DatabaseBackup,
  Files,
  ListChecks,
  Plug,
  FolderOpen,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  UsersRound,
  X,
} from 'lucide-react';

type SidebarProps = {
  user: { email: string; picture?: string | null; role: 'admin' | 'editor' | 'viewer' } | null;
  view: 'files' | 'accounts' | 'mcp' | 'indexing' | 'backup';
  canManage: boolean;
  canViewIndex: boolean;
  onBackup: () => void;
  onIndex: () => void;
  onFiles: () => void;
  onManage: () => void;
  onMcp: () => void;
  onLogout: () => void;
};
function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">
        <FolderOpen />
      </span>
      <span>워크스페이스</span>
    </div>
  );
}
export function Sidebar({
  user,
  view,
  canManage,
  canViewIndex,
  onIndex,
  onBackup,
  onFiles,
  onManage,
  onMcp,
  onLogout,
}: SidebarProps) {
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    try {
      setCompact(localStorage.getItem('cibo-sidebar') === 'compact');
    } catch {}
    const mobile = window.matchMedia('(max-width: 760px)');
    function resize() {
      if (!mobile.matches) drawer.current?.close();
    }
    mobile.addEventListener('change', resize);
    return () => mobile.removeEventListener('change', resize);
  }, []);
  function toggle() {
    setCompact(!compact);
    try {
      localStorage.setItem('cibo-sidebar', compact ? 'expanded' : 'compact');
    } catch {}
  }
  function select(action: () => void) {
    drawer.current?.close();
    action();
  }
  const label = compact ? '사이드바 펼치기' : '사이드바 접기';
  const navigation = user && (
    <nav aria-label="워크스페이스">
      <button
        title="팀 문서 공간"
        aria-label="팀 문서 공간"
        aria-current={view === 'files' ? 'page' : undefined}
        onClick={() => select(onFiles)}
      >
        <Files />
        <span>팀 문서 공간</span>
      </button>
      <button
        title="MCP 연결"
        aria-label="MCP 연결"
        aria-current={view === 'mcp' ? 'page' : undefined}
        onClick={() => select(onMcp)}
      >
        <Plug />
        <span>MCP 연결</span>
      </button>
      {canViewIndex && (
        <button
          title="색인 관리"
          aria-label="색인 관리"
          aria-current={view === 'indexing' ? 'page' : undefined}
          onClick={() => select(onIndex)}
        >
          <ListChecks />
          <span>색인 관리</span>
        </button>
      )}
      {canManage && <button title="백업 관리" aria-label="백업 관리"
        aria-current={view === 'backup' ? 'page' : undefined} onClick={() => select(onBackup)}>
        <DatabaseBackup /><span>백업 관리</span>
      </button>}
      {canManage && (
        <button
          title="계정 관리"
          aria-label="계정 관리"
          aria-current={view === 'accounts' ? 'page' : undefined}
          onClick={() => select(onManage)}
        >
          <UsersRound />
          <span>계정 관리</span>
        </button>
      )}
    </nav>
  );
  const profile = user && (
    <div className="profile">
      <span className="avatar" title={user.email} aria-hidden="true">
        {user.picture && user.picture !== failedPicture ? (
          <img src={user.picture} alt="" width={32} height={32} referrerPolicy="no-referrer"
            onError={() => setFailedPicture(user.picture ?? null)} />
        ) : user.email.slice(0, 1).toUpperCase()}
      </span>
      <div className="identity">
        <strong title={user.email}>{user.email}</strong>
        <small>
          {{ admin: '관리자', editor: '편집자', viewer: '조회자' }[user.role]}
        </small>
      </div>
      <button
        className="icon"
        aria-label="로그아웃"
        title="로그아웃"
        onClick={() => select(onLogout)}
      >
        <LogOut />
      </button>
    </div>
  );
  return (
    <>
      <aside
        id="desktop-sidebar"
        className={'rail desktop-rail' + (compact ? ' compact' : '')}
      >
        <div className="rail-head">
          <Brand />
          <button
            className="rail-toggle"
            aria-label={label}
            title={label}
            aria-expanded={!compact}
            aria-controls="desktop-sidebar"
            onClick={toggle}
          >
            {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
        </div>
        {navigation}
        {profile}
      </aside>
      <header className="mobile-bar">
        <button
          className="rail-toggle"
          aria-label="메뉴 열기"
          aria-controls="mobile-sidebar"
          aria-expanded={open}
          onClick={() => {
            drawer.current?.showModal();
            setOpen(true);
          }}
        >
          <Menu />
        </button>
        <span className="product-wordmark"><img src="/icon.png" alt="" width="24" height="24"/>Cibo <b>Drive</b></span>
        <ThemeSwitch />
      </header>
      <dialog
        id="mobile-sidebar"
        className="drawer rail"
        ref={drawer}
        aria-label="사이드바"
        onClose={() => setOpen(false)}
        onClick={(e) => {
          if (e.target !== e.currentTarget) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (e.clientX >= rect.right || e.clientX < rect.left)
            drawer.current?.close();
        }}
      >
        <div className="rail-head">
          <Brand />
          <button
            className="rail-toggle"
            autoFocus
            aria-label="메뉴 닫기"
            onClick={() => drawer.current?.close()}
          >
            <X />
          </button>
        </div>
        {navigation}
        {profile}
      </dialog>
    </>
  );
}
