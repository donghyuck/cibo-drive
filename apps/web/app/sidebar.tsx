import type { StorageRoot } from './storage-settings';
import { useDriveLocale } from './drive-language';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  FileText,
  HelpCircle,
  ShieldCheck,
  ChevronUp,
  Settings2,
  Database,
  Files,
  Search,
  Cloud,
  Plug,
  Trash2,
  Tags,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from 'lucide-react';

import type { PersonalWorkspace } from './personal-drives';

export type WorkspaceView = 'files' | 'keywords' | 'evidence' | 'trash' | PersonalWorkspace;
type SidebarProps = {
  user: { email: string; picture?: string | null; role: 'admin' | 'editor' | 'viewer'; space_id: number | null; teams?: { id:number; name:string }[] };
  switchingTeam: boolean;
  onTeam: (id: number) => void;
  view: WorkspaceView | 'settings' | null;
  canSearch: boolean;
  canUsePersonal: boolean;
  canTrash: boolean;
  roots:StorageRoot[]; currentRoot?:string; onRoot:(id:string)=>void;
  onNavigate: (view: WorkspaceView) => void;
  onSettings: () => void;
  onLogout: () => void;
};
function Brand() {
  return <div className="brand"><img src="/icon.png" alt="" width="26" height="26" /><strong>Cibo Drive</strong></div>;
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
  const {label} = useDriveLocale();
  const role = {admin:label('관리자','Administrator'),editor:label('편집자','Editor'),viewer:label('조회자','Viewer')}[user.role];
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
      <summary ref={trigger} aria-label={label('계정 메뉴','Account menu')} title={user.email}>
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
        <button onClick={() => run(onSettings)}><Settings2 />{label('설정','Settings')}</button>
        <details className="account-help" onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary><HelpCircle aria-hidden="true" />{label('도움말','Help')}<ChevronRight aria-hidden="true" /></summary>
          <nav className="account-help-links" aria-label={label('서비스 안내','Service information')}>
            {([
              { href: '/about', title: label('서비스 소개','About Cibo Drive'), Icon: BookOpen },
              { href: '/terms', title: label('서비스 이용약관','Terms of Service'), Icon: FileText },
              { href: '/privacy', title: label('개인정보 처리방침','Privacy Policy'), Icon: ShieldCheck },
            ]).map(({ href, title, Icon }) => (
              <a key={href} href={href} target="_blank" rel="noopener">
                <Icon aria-hidden="true" />{title}<ArrowUpRight aria-hidden="true" />
              </a>
            ))}
          </nav>
        </details>
        <button onClick={() => run(onLogout)}><LogOut />{label('로그아웃','Sign out')}</button>
      </div>
    </details>
  );
}

const initialWidth = 228;
const minWidth = 184;
const maxWidth = 420;
const clampWidth = (width: number) => Math.max(minWidth, Math.min(maxWidth, width));

export function Sidebar({ user, view, canSearch, canUsePersonal, canTrash, roots, currentRoot, onRoot, onNavigate, onSettings, onLogout, switchingTeam, onTeam }: SidebarProps) {
  const [compact, setCompact] = useState(false);
  const [width, setWidth] = useState(initialWidth);
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const rail = useRef<HTMLElement>(null);
  const drag = useRef<{x:number; width:number} | null>(null);
  useEffect(() => {
    try {
      setCompact(localStorage.getItem('cibo-sidebar') === 'compact');
      const stored = localStorage.getItem('cibo-sidebar-width');
      if (stored && Number.isFinite(Number(stored))) setWidth(clampWidth(Number(stored)));
    } catch {}
    const mobile = window.matchMedia('(max-width: 760px)');
    function resize() {
      if (!mobile.matches) drawer.current?.close();
    }
    mobile.addEventListener('change', resize);
    return () => mobile.removeEventListener('change', resize);
  }, []);
  useEffect(() => {
    rail.current?.closest<HTMLElement>('.shell')?.style.setProperty('--drive-rail-width', width + 'px');
  }, [width]);

  function changeWidth(value: number, save = true) {
    const next = Math.round(clampWidth(value));
    setWidth(next);
    if (save) { try { localStorage.setItem('cibo-sidebar-width', String(next)); } catch {} }
  }
  function resizeWithKeyboard(event: KeyboardEvent) {
    const next = { ArrowLeft:width-12, ArrowRight:width+12, Home:minWidth, End:maxWidth }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    changeWidth(next);
  }
  function finishResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    changeWidth(drag.current.width + event.clientX - drag.current.x);
    drag.current = null;
  }
  function toggle() {
    setCompact(!compact);
    try { localStorage.setItem('cibo-sidebar', compact ? 'expanded' : 'compact'); } catch {}
  }
  function select(action: () => void) {
    drawer.current?.close();
    action();
  }
  const {label} = useDriveLocale();
  const toggleLabel = compact ? label('사이드바 펼치기','Expand sidebar') : label('사이드바 접기','Collapse sidebar');
  const teams = user.teams ?? [];
  const navigation = (
    <nav aria-label={label('워크스페이스','Workspace')}>
      {(teams.length > 1 || (teams.length === 1 && !user.space_id)) && (
        <label className="team-picker">
          {label('팀 선택','Select team')}
          <select value={user.space_id ?? ''} disabled={switchingTeam}
            onChange={event=>onTeam(Number(event.target.value))}>
            <option value="" disabled>{label('접근할 팀 선택','Choose a team')}</option>
            {teams.map(team=><option key={team.id} value={team.id}>{team.name}</option>)}
          </select>
        </label>
      )}
      <div className="drive-navigation">
        <button aria-label={label('드라이브','Drive')} title={label('드라이브','Drive')} aria-current={view === 'files' ? 'page' : undefined}
          onClick={() => select(() => onNavigate('files'))}><Files aria-hidden="true" /><span>{label('드라이브','Drive')}</span></button>
        {(canSearch || canTrash || canUsePersonal) && <div className="drive-nav-children" role="group"
          aria-label={label('드라이브 하위 메뉴','Drive navigation')}>
          {roots.map(root=><button key={root.id} data-storage-root={root.id} title={root.name} aria-label={root.name}
            aria-current={view==='files' && currentRoot===root.id?'page':undefined} onClick={()=>select(()=>onRoot(root.id))}>
            <Database aria-hidden="true"/><span>{root.name}</span></button>)}
          {canUsePersonal && <>
            <button aria-label={label('내 드라이브','My drives')} title={label('내 드라이브','My drives')}
              aria-current={view === 'personal' ? 'page' : undefined} onClick={() => select(() => onNavigate('personal'))}>
              <Cloud aria-hidden="true"/><span>{label('내 드라이브','My drives')}</span>
            </button>
            <button aria-label={label('통합 검색','Search across storage')} title={label('통합 검색','Search across storage')}
              aria-current={view === 'storage-search' ? 'page' : undefined} onClick={() => select(() => onNavigate('storage-search'))}>
              <Search aria-hidden="true"/><span>{label('통합 검색','Search across storage')}</span>
            </button>
          </>}
          {canSearch && <button aria-label={label('키워드 검색','Keyword search')} title={label('키워드 검색','Keyword search')}
            aria-current={view === 'keywords' ? 'page' : undefined} onClick={() => select(() => onNavigate('keywords'))}>
            <Tags aria-hidden="true" /><span>{label('키워드 검색','Keyword search')}</span>
          </button>}
          {canTrash && <button aria-label={label('휴지통','Trash')} title={label('휴지통','Trash')} aria-current={view === 'trash' ? 'page' : undefined}
            onClick={() => select(() => onNavigate('trash'))}><Trash2 aria-hidden="true" /><span>{label('휴지통','Trash')}</span></button>}
        </div>}
      </div>
      {canUsePersonal && <button aria-label={label('플러그인','Plugins')} title={label('플러그인','Plugins')}
        aria-current={view === 'plugins' ? 'page' : undefined} onClick={() => select(() => onNavigate('plugins'))}>
        <Plug aria-hidden="true"/><span>{label('플러그인','Plugins')}</span>
      </button>}
      {canSearch && <button aria-label={label('지식 검색','Knowledge Search')} title={label('지식 검색','Knowledge Search')} aria-current={view === 'evidence' ? 'page' : undefined}
        onClick={() => select(() => onNavigate('evidence'))}><Search aria-hidden="true" /><span>{label('지식 검색','Knowledge Search')}</span></button>}
    </nav>
  );
  const profile = <AccountMenu user={user} onSettings={() => select(onSettings)} onLogout={() => select(onLogout)} />;
  return (
    <>
      <aside ref={rail} id="desktop-sidebar" className={'rail desktop-rail' + (compact ? ' compact' : '')}>
        <div className="rail-head">
          <Brand />
          <button className="rail-toggle" aria-label={toggleLabel} title={toggleLabel}
            aria-expanded={!compact} aria-controls="desktop-sidebar" onClick={toggle}>
            {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
        </div>
        {navigation}
        {profile}
        {!compact && <div className="rail-resize-handle" role="separator" tabIndex={0}
          aria-label={label('사이드바 너비','Sidebar width')} aria-orientation="vertical" aria-controls="desktop-sidebar"
          aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width}
          onKeyDown={resizeWithKeyboard} onDoubleClick={() => changeWidth(initialWidth)}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            drag.current = {x:event.clientX, width};
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (drag.current) changeWidth(drag.current.width + event.clientX - drag.current.x, false);
          }}
          onPointerUp={finishResize} onPointerCancel={() => { drag.current = null; }} />}
      </aside>
      <header className="mobile-bar">
        <button className="rail-toggle" aria-label={label('메뉴 열기','Open menu')} aria-controls="mobile-sidebar" aria-expanded={open}
          onClick={() => { drawer.current?.showModal(); setOpen(true); }}><Menu /></button>
        <span className="product-wordmark"><img src="/icon.png" alt="" width="24" height="24"/>Cibo <b>Drive</b></span>
      </header>
      <dialog id="mobile-sidebar" className="drawer rail" ref={drawer} aria-label={label('사이드바','Sidebar')}
        onClose={() => setOpen(false)} onClick={event => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX >= rect.right || event.clientX < rect.left) drawer.current?.close();
        }}>
        <div className="rail-head"><Brand />
          <button className="rail-toggle" autoFocus aria-label={label('메뉴 닫기','Close menu')} onClick={() => drawer.current?.close()}><X /></button>
        </div>
        {navigation}
        {profile}
      </dialog>
    </>
  );
}
