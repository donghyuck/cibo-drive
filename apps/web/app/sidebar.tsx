import { DriveTheme, ThemeSwitch } from './drive-theme';
import { useContext, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronRight,
  FileText,
  HelpCircle,
  ShieldCheck,
  ChevronUp,
  DatabaseBackup,
  Moon,
  Settings2,
  Sun,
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
function AccountMenu({ user, onSettings, onLogout }: {
  user: NonNullable<SidebarProps['user']>;
  onSettings: () => void;
  onLogout: () => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) {
        menu.current.open = false;
      }
    }
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  function run(action: () => void) {
    trigger.current?.focus();
    if (menu.current) menu.current.open = false;
    action();
  }
  const role = { admin: '관리자', editor: '편집자', viewer: '조회자' }[user.role];
  return (
    <details
      className="account-menu"
      ref={menu}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && menu.current?.open) {
          event.preventDefault();
          event.stopPropagation();
          menu.current.open = false;
          trigger.current?.focus();
        }
      }}
    >
      <summary ref={trigger} aria-label="계정 메뉴" title={user.email}>
        <span className="avatar" aria-hidden="true">
          {user.picture && user.picture !== failedPicture ? (
            <img src={user.picture} alt="" width={28} height={28} referrerPolicy="no-referrer"
              onError={() => setFailedPicture(user.picture ?? null)} />
          ) : user.email.slice(0, 1).toUpperCase()}
        </span>
        <span className="account-menu-name">{user.email.split('@')[0]}</span>
        <ChevronUp className="account-menu-chevron" aria-hidden="true" />
      </summary>
      <div className="account-popover">
        <div className="account-menu-identity">
          <strong>{user.email}</strong>
          <small>{role}</small>
        </div>
        <button onClick={() => run(onSettings)}><Settings2 />화면 설정</button>
        <details className="account-help" onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary><HelpCircle aria-hidden="true" />도움말<ChevronRight aria-hidden="true" /></summary>
          <nav className="account-help-links" aria-label="서비스 안내">
            {([
              { href: '/about', title: '서비스 소개', Icon: BookOpen },
              { href: '/terms', title: '서비스 이용약관', Icon: FileText },
              { href: '/privacy', title: '개인정보 처리방침', Icon: ShieldCheck },
            ]).map(({ href, title, Icon }) => (
              <a key={href} href={href} target="_blank" rel="noopener">
                <Icon aria-hidden="true" />{title}<ArrowUpRight aria-hidden="true" />
              </a>
            ))}
          </nav>
        </details>
        <button onClick={() => run(onLogout)}><LogOut />로그아웃</button>
      </div>
    </details>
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
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const settings = useRef<HTMLDialogElement>(null);
  const { appearance, choose } = useContext(DriveTheme);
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
    <AccountMenu user={user} onSettings={() => settings.current?.showModal()}
      onLogout={() => select(onLogout)} />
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
      <dialog className="appearance-dialog" ref={settings} aria-labelledby="appearance-heading">
        <header>
          <h2 id="appearance-heading">화면 설정</h2>
          <button className="icon" aria-label="설정 닫기" onClick={() => settings.current?.close()}><X /></button>
        </header>
        <fieldset>
          <legend>테마</legend>
          <div className="appearance-options">
            {([{ value: 'day', label: '주간', Icon: Sun }, { value: 'night', label: '야간', Icon: Moon }] as const)
              .map(({ value, label, Icon }) => (
                <label key={value} data-scheme={value}>
                  <input type="radio" name="appearance" value={value}
                    checked={appearance === value} onChange={() => choose(value)} />
                  <span className="appearance-sample" aria-hidden="true"><Icon /></span>
                  <span className="appearance-caption">{label}{appearance === value && <Check aria-hidden="true" />}</span>
                </label>
              ))}
          </div>
        </fieldset>
      </dialog>
    </>
  );
}
