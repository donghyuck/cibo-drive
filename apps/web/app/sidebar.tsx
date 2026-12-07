import {OneDriveLogo} from '../design-preview/onedrive-logo';
import {locations,designPreview} from '../design-preview/locations';
import type {PersonalHomeRoot} from '../design-preview/drive-workspace';
import type { StorageRoot } from './storage-settings';
import { useDriveLocale } from './drive-language';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowUpRight,
  TriangleAlert,
  BookOpen,
  ChevronRight,
  Check,
  FileText,
  HelpCircle,
  ShieldCheck,
  ChevronUp,
  Settings2,
  Cloud,
  Database,
  Files,
  Search,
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
  view: WorkspaceView | 'plugins' | 'settings' | null;
  canSearch: boolean;
  canUsePersonal: boolean;
  canTrash: boolean;
  roots: StorageRoot[];
  personalRoots?: PersonalHomeRoot[];
  currentRoot?: string;
  onRoot: (id: string) => void;
  onNavigate: (view: WorkspaceView) => void;
  onPlugins: () => void;
  onSettings: () => void;
  backupWarning?: string;
  onBackup: () => void;
  onLogout: () => void;
};
function Brand() {
  return <div className="brand"><img src="/icon.png" alt="" width="26" height="26" /><strong>Cibo Drive</strong></div>;
}
function AccountMenu({ user, onSettings, onLogout, backupWarning, onBackup }: {
  user: NonNullable<SidebarProps['user']>;
  onSettings: () => void;
  backupWarning?: string;
  onBackup: () => void;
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
  const backupLabel = label('백업 확인 필요','Backup needs attention');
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
      <summary ref={trigger} aria-label={label('계정 메뉴','Account menu')}
        aria-description={backupWarning ? backupLabel : undefined} title={backupWarning ? user.email + ' · ' + backupLabel : user.email}>
        <span className="avatar" aria-hidden="true">
          {user.picture && user.picture !== failedPicture ? (
            <img src={user.picture} alt="" width={28} height={28} referrerPolicy="no-referrer"
              onError={() => setFailedPicture(user.picture ?? null)} />
          ) : user.email.slice(0, 1).toUpperCase()}
        </span>
        <span className="account-menu-name">{user.email.split('@')[0]}</span>
        {backupWarning && <TriangleAlert className="account-backup-marker" size={16} aria-hidden="true" />}
        <ChevronUp className="account-menu-chevron" aria-hidden="true" />
      </summary>
      <div className="account-popover">
        <div className="account-menu-identity">
          <strong>{user.email}</strong>
          <small>{role}</small>
        </div>
        {backupWarning && <button type="button" className="account-backup-warning" onClick={() => run(onBackup)}>
          <TriangleAlert aria-hidden="true" />{backupLabel}
        </button>}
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

export function Sidebar({ user, view, canSearch, canUsePersonal, canTrash, roots, personalRoots=[], currentRoot, onRoot, onNavigate, onPlugins, onSettings, backupWarning, onBackup, onLogout, switchingTeam, onTeam }: SidebarProps) {
  const [compact, setCompact] = useState(false);
  const [width, setWidth] = useState(initialWidth);
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const rail = useRef<HTMLElement>(null);
  const railToggle = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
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
  function changeCompact(next: boolean) {
    setCompact(next);
    try { localStorage.setItem('cibo-sidebar', next ? 'compact' : 'expanded'); } catch {}
  }
  function collapseAfterResize() {
    changeWidth(minWidth);
    changeCompact(true);
    railToggle.current?.focus();
  }
  function resizeWithKeyboard(event: KeyboardEvent) {
    const next = { ArrowLeft:width-12, ArrowRight:width+12, Home:minWidth, End:maxWidth }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (event.key === 'ArrowLeft' && width === minWidth) collapseAfterResize();
    else changeWidth(next);
  }
  function finishResize(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    const delta = event.clientX - active.x;
    const next = active.width + delta;
    if (delta < 0 && next <= minWidth) collapseAfterResize();
    else changeWidth(next);
  }
  function cancelResize(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    changeWidth(active.width, false);
  }
  function select(action: () => void) {
    drawer.current?.close();
    action();
  }
  const {label} = useDriveLocale();
  const toggleLabel = compact ? label('사이드바 펼치기','Expand sidebar') : label('사이드바 접기','Collapse sidebar');
  const teams = user.teams ?? [];
  const [driveExpanded,setDriveExpanded]=useState(true);
  const popup=useRef<HTMLDivElement>(null);
  const [popupOpen,setPopupOpen]=useState(false);
  function toggleDrivePopup(trigger:HTMLButtonElement) {
    const panel=popup.current;
    if(!panel) return;
    if(panel.matches(':popover-open')) {panel.hidePopover();return;}
    const anchor=trigger.getBoundingClientRect();
    panel.style.left=(anchor.right+8)+'px';
    panel.style.top=anchor.top+'px';
    panel.showPopover();
    panel.style.top=Math.max(8,Math.min(anchor.top,window.innerHeight-panel.offsetHeight-8))+'px';
    panel.querySelector<HTMLButtonElement>('[aria-current=page],button')?.focus({preventScroll:true});
  }
  const driveItems=(floating:boolean)=> <>{[false,true].map(personal=>{
    const group = designPreview ? roots.filter(r=>Boolean(locations().find(v=>v.id===r.id)?.personal)===personal)
      : personal ? personalRoots : roots;
    if (!group.length) {
      if (!personal || !canUsePersonal) return null;
      if(floating) return <div key="personal-empty">
        <span className="ux-group">{label('개인 저장소','Personal storage')}</span>
        <button type="button" onClick={()=>{popup.current?.hidePopover();select(onPlugins);}}>
          <OneDriveLogo/><span>{label('OneDrive 연결','Connect OneDrive')}</span>
        </button>
      </div>;
      return <details key="personal-empty" className="storage-nav-group" open>
        <summary><span>{label('개인 저장소','Personal storage')}</span><ChevronRight size={14} aria-hidden="true"/></summary>
        <div className="personal-storage-empty">
          <OneDriveLogo/>
          <strong>Microsoft OneDrive</strong>
          <p>{label('OneDrive에 저장한 파일과 폴더를 시보에서 열어보세요.','Open your OneDrive files and folders in Cibo.')}</p>
          <button type="button" onClick={()=>{
            if(floating) popup.current?.hidePopover();
            select(onPlugins);
          }}>{label('OneDrive 연결','Connect OneDrive')}</button>
        </div>
      </details>;
    }
    const groupName = personal ? label('개인 저장소','Personal storage') : label('팀 드라이브','Team drives');
    const rows = <ul className="storage-nav-list" aria-label={groupName}>
        {group.map(root => <li key={root.id}>
          <button title={root.name} aria-current={(view==='files' || view==='personal') && currentRoot===root.id ? 'page' : undefined}
            onClick={() => {
              if (floating) popup.current?.hidePopover();
              select(() => onRoot(root.id));
            }}>
            {personal ? <Cloud aria-hidden="true"/> : <Database aria-hidden="true"/>}
            <span>{root.name}</span>
            {floating && (view==='files' || view==='personal') && currentRoot===root.id && <Check className="drive-popover-check" aria-hidden="true"/>}
          </button>
        </li>)}
      </ul>;
    return !floating
      ? <details key={groupName} className="storage-nav-group" open>
          <summary><span>{groupName}</span><ChevronRight size={14} aria-hidden="true"/></summary>
          {rows}
        </details>
      : <div key={groupName}>{floating && <span className="ux-group">{groupName}</span>}{rows}</div>;
  })}</>;
  function storageSearchNavigation(navigate: (view: WorkspaceView) => void) {
    if (designPreview || !canUsePersonal) return null;
    return <button type="button" title={label('통합 검색','Search across storage')}
        aria-current={view === 'storage-search' ? 'page' : undefined} onClick={() => navigate('storage-search')}>
        <Search aria-hidden="true"/><span>{label('통합 검색','Search across storage')}</span>
      </button>;
  }
  const navigation = (showChildren: boolean) => (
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
      {canSearch && <button aria-label={label('지식 검색','Knowledge Search')} title={label('지식 검색','Knowledge Search')}
        aria-current={view === 'evidence' ? 'page' : undefined} onClick={() => select(() => onNavigate('evidence'))}>
        <Search aria-hidden="true" /><span>{label('지식 검색','Knowledge Search')}</span>
      </button>}
      <div className="drive-nav-parent">
      <button aria-label={label('드라이브','Drive')} title={label('드라이브','Drive')}
        aria-current={view === 'files' && (!currentRoot || (!!showChildren)) ? 'page' : undefined} aria-expanded={!showChildren ? popupOpen : undefined}
        aria-controls={!showChildren ? "compact-drive-popup" : undefined}
        onClick={event=>{if(!showChildren) toggleDrivePopup(event.currentTarget);
          else select(()=>onNavigate('files'));}}>
        <Cloud aria-hidden="true" /><span>{label('드라이브','Drive')}</span>
      </button>
      {showChildren && (canSearch || canUsePersonal) && <button type="button" className="drive-nav-disclosure"
        aria-expanded={driveExpanded} aria-label={driveExpanded?'드라이브 목록 접기':'드라이브 목록 펼치기'}
        onClick={()=>setDriveExpanded(!driveExpanded)}><ChevronRight size={15}/></button>}
      </div>
      {showChildren && driveExpanded && (roots.length > 0 || canSearch || canUsePersonal) && <div className="drive-nav-children"
        role="group" aria-label={label('드라이브 하위 메뉴','Drive navigation')}>
        {driveItems(false)}
      </div>}
      {showChildren && storageSearchNavigation(view => select(() => onNavigate(view)))}
      {showChildren && canSearch && <button aria-label={label('키워드 검색','Keyword search')} title={label('키워드 검색','Keyword search')}
          aria-current={view === 'keywords' ? 'page' : undefined} onClick={() => select(() => onNavigate('keywords'))}>
          <Tags aria-hidden="true" /><span>{label('키워드 검색','Keyword search')}</span>
        </button>}
      {canUsePersonal && <button aria-label="플러그인" title="플러그인"
        aria-current={view==='plugins'?'page':undefined} onClick={()=>select(onPlugins)}>
        <Plug aria-hidden="true"/><span>플러그인</span>
      </button>}
    </nav>
  );
  const profile = <AccountMenu user={user} backupWarning={backupWarning} onBackup={() => select(onBackup)} onSettings={() => select(onSettings)} onLogout={() => select(onLogout)} />;
  const footer = (
    <div className="rail-footer">
      {canTrash && <nav aria-label={label('보조 메뉴','Secondary navigation')}>
        <button aria-label={label('휴지통','Trash')} title={label('휴지통','Trash')}
          aria-current={view === 'trash' ? 'page' : undefined} onClick={() => select(() => onNavigate('trash'))}>
          <Trash2 aria-hidden="true" /><span>{label('휴지통','Trash')}</span>
        </button>
      </nav>}
      {profile}
    </div>
  );
  return (
    <>
      <aside ref={rail} id="desktop-sidebar" className={'rail desktop-rail' + (compact ? ' compact' : '')}>
        <div className="rail-head">
          <Brand />
          <button ref={railToggle} className="rail-toggle" aria-label={toggleLabel} title={toggleLabel}
            aria-expanded={!compact} aria-controls="desktop-sidebar" onClick={() => changeCompact(!compact)}>
            {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
        </div>
        {navigation(!compact)}
        {compact && <div id="compact-drive-popup" className="ux-float" popover="auto" ref={popup}
          onToggle={event=>setPopupOpen(event.currentTarget.matches(':popover-open'))}
          role="group" aria-label={label('드라이브 메뉴','Drive menu')}>
          <button type="button" aria-current={view==='files'&&!currentRoot?'page':undefined}
            onClick={()=>{popup.current?.hidePopover();onNavigate('files');}}>
            <Cloud size={16} aria-hidden="true"/><span>{label('드라이브 홈','Drive home')}</span>
          </button>
          {driveItems(true)}
          {storageSearchNavigation(view => { popup.current?.hidePopover(); onNavigate(view); })}
          {canSearch && <button type="button" aria-current={view==='keywords'?'page':undefined}
            onClick={()=>{popup.current?.hidePopover();onNavigate('keywords');}}>
            <Tags size={16} aria-hidden="true"/><span>{label('키워드 검색','Keyword search')}</span>
          </button>}
        </div>}
        {footer}
        {!compact && <div className="rail-resize-handle" role="separator" tabIndex={0}
          aria-label={label('사이드바 너비','Sidebar width')} aria-orientation="vertical" aria-controls="desktop-sidebar"
          aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width}
          onKeyDown={resizeWithKeyboard} onDoubleClick={() => changeWidth(initialWidth)}
          onPointerDown={event => {
            if (event.button !== 0 || drag.current) return;
            event.preventDefault();
            drag.current = {pointerId:event.pointerId, x:event.clientX, width};
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            const active = drag.current;
            if (active?.pointerId === event.pointerId) {
              changeWidth(active.width + event.clientX - active.x, false);
            }
          }}
          onPointerUp={finishResize} onPointerCancel={cancelResize} onLostPointerCapture={cancelResize} />}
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
        {navigation(true)}
        {footer}
      </dialog>
    </>
  );
}
