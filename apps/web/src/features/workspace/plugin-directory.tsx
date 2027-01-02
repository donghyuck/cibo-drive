import {SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { Check, ChevronDown, ChevronRight, CircleMinus, Ellipsis, ExternalLink, LoaderCircle, Plus, Search, Settings, X } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { OperationNoticeContext } from './operation-toast';
import { PreviewCloseButton } from './preview-close-button';
import { WorkspaceHero } from './workspace-hero';

export type PluginCategory = 'all' | 'storage' | 'version' | 'mail';
export type PluginView = 'browse' | 'connected';

const categories = [
  { id: 'all', ko: '모든 카테고리', en: 'All categories' },
  { id: 'storage', ko: '저장소', en: 'Storage' },
  { id: 'version', ko: '버전 관리', en: 'Version control' },
  { id: 'mail', ko: '메일', en: 'Mail' },
] as const;

export const directoryProviders = [
  { id: 'onedrive', category: 'storage', terms: 'Microsoft OneDrive 원드라이브 저장소 파일' },
  { id: 'mybox', category: 'storage', terms:'NAVER MYBOX 네이버 마이박스 MBox 저장소 파일' },
  { id: 'google', category: 'storage', terms: 'Google Drive 구글 드라이브 구글드라이브 저장소 파일' },
  { id: 'gitlab', category: 'version', terms:'GitLab 깃랩 Git 리포지토리 소스 코드 이슈 버전 관리' },
  { id: 'svn', category: 'version', terms: 'Apache Subversion SVN 서브버전 리포지토리 버전 관리 경로 색인' },
  { id: 'naver', category: 'mail', terms: 'Naver 네이버 메일 이메일' },
  { id: 'bizbee', category: 'mail', terms: 'Bizbee 비즈비 메일 이메일' },
] as const;

export function PluginDirectoryToolbar({ layoutSwitch, view, category, query, onView, onCategory, onQuery }: {
  layoutSwitch: ReactNode;
  view: PluginView;
  category: PluginCategory;
  query: string;
  onView: (value: PluginView) => void;
  onCategory: (value: PluginCategory) => void;
  onQuery: (value: string) => void;
}) {
  const { label } = useDriveLocale();
  const selectedCategory = categories.find((entry) => entry.id === category) ?? categories[0];
  const search = useRef<HTMLInputElement>(null);
  const viewControls = useRef<HTMLDivElement>(null);
  const previousView = useRef(view);
  const categoryMenu = useRef<HTMLDetailsElement>(null);
  const categoryTrigger = useRef<HTMLElement>(null);

  useEffect(() => {
    function dismissOutside(event: PointerEvent) {
      const menu = categoryMenu.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, []);

  useEffect(() => {
    if (previousView.current !== view && document.activeElement === document.body) {
      viewControls.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    }
    previousView.current = view;
  }, [view]);

  function closeCategoryMenu() {
    if (categoryMenu.current) categoryMenu.current.open = false;
    categoryTrigger.current?.focus();
  }

  return <div className="plugin-directory-toolbar">
    <div className="plugin-directory-search icon-search-field">
      <Search size={17} aria-hidden />
      <SearchInput ref={search} value={query} aria-label={label('플러그인 이름 검색', 'Search plugins')}
        placeholder={label('찾을 플러그인 이름 입력', 'Find a plugin by name')}
        onChange={(event) => onQuery(event.target.value)} />
      {query && <button type="button" aria-label={label('검색 지우기', 'Clear search')} onClick={() => { onQuery(''); search.current?.focus(); }}>
        <X size={17} aria-hidden />
      </button>}
    </div>
    <div className="plugin-directory-navigation">
      <div ref={viewControls} className="plugin-view-toggle segmented-control" role="group" aria-label={label('플러그인 보기', 'Plugin views')}>
        <button type="button" aria-pressed={view === 'browse'} onClick={() => onView('browse')}>
          {label('둘러보기', 'Browse')}
        </button>
        <button type="button" aria-pressed={view === 'connected'} onClick={() => onView('connected')}>
          {label('내 연결', 'My connections')}
        </button>
      </div>
      <div className="plugin-display-controls">
        <details ref={categoryMenu} className="plugin-directory-category"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && event.currentTarget.open) {
              event.preventDefault();
              closeCategoryMenu();
            }
          }}>
          <summary className="choice-trigger" ref={categoryTrigger}>
            {label(selectedCategory.ko, selectedCategory.en)}
            <ChevronDown size={15} aria-hidden />
          </summary>
          <div className="plugin-category-options choice-menu choice-options" role="group" aria-label={label('플러그인 카테고리', 'Plugin category')}>
            {categories.map((entry) => <button key={entry.id} type="button" aria-pressed={entry.id === category}
              onClick={() => {
                onCategory(entry.id);
                closeCategoryMenu();
              }}>
              {label(entry.ko, entry.en)}
              {entry.id === category && <Check size={15} aria-hidden />}
            </button>)}
          </div>
        </details>
        {layoutSwitch}
      </div>
    </div>
  </div>;
}

export function PluginDirectoryPage({ children, onAdd, onBack, settingsName }: {
  children: ReactNode;
  onAdd?: () => void;
  onBack?: () => void;
  settingsName?: string;
}) {
  const { label } = useDriveLocale();
  const title = onBack ? label('연결 설정', 'Connection settings') : label('플러그인', 'Plugins');
  const heading = useRef<HTMLHeadingElement>(null);
  const inSettings = !!onBack;
  const previousView = useRef(inSettings);
  useEffect(() => {
    if (previousView.current !== inSettings) heading.current?.focus();
    previousView.current = inSettings;
  }, [inSettings]);
  return <section className="plugin-catalog-page" data-connection-settings={inSettings || undefined} aria-label={title}>
    {onBack && <nav className="plugin-settings-path" aria-label={label('현재 위치', 'Current location')}>
      <button type="button" onClick={onBack}>{label('플러그인', 'Plugins')}</button>
      <ChevronRight size={14} aria-hidden />
      <span aria-current="page">{settingsName}</span>
    </nav>}
    <WorkspaceHero scene="plugins" className="plugin-catalog-heading">
      <div><h1 ref={heading} tabIndex={-1}>{title}</h1>
        {!onBack && <p>{label('저장소, 버전 관리, 메일 연결을 관리합니다.', 'Manage your storage, version control, and mail connections.')}</p>}</div>
      {onAdd && <button type="button" onClick={onAdd}>
        <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
      </button>}
    </WorkspaceHero>
    <div className="plugin-catalog-body">{children}</div>
  </section>;
}


export function PluginBrowseActions({ name, onManage, onOpen, onConnect, connectAnother, disabled, removals }: {
  name: string;
  onManage?: () => void;
  onOpen?: () => void;
  onConnect?: () => void;
  connectAnother?: boolean;
  disabled?: boolean;
  removals?: { id: string; name: string; remove: () => Promise<void> }[];
}) {
  const { label } = useDriveLocale();
  const notify = useContext(OperationNoticeContext);
  const [removing, setRemoving] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const disclosure = useRef<HTMLElement>(null);
  const connectLabel = label(name + ' 연결', 'Connect ' + name);
  async function removeConnection(target: NonNullable<typeof removals>[number]) {
    setRemoving(true);
    notify({ message: label(`${name} 연결을 삭제하는 중…`, `Removing ${name} connection…`) });
    try {
      await target.remove();
      notify({ message: label(`${name} 연결을 삭제했습니다.`, `${name} connection removed.`) });
    } catch (error) {
      const reason = error instanceof Error ? ' ' + error.message : '';
      notify({ message: label(`${name} 연결 삭제에 실패했습니다.`, `Could not remove ${name} connection.`) + reason });
    } finally {
      setRemoving(false);
    }
  }
  const manageLabel = label(name + ' 연결 관리', 'Manage ' + name);
  function choose(action: () => void) {
    if (menu.current) menu.current.open = false;
    disclosure.current?.focus();
    action();
  }
  if (!onManage) return <button type="button" className="plugin-icon-control"
    aria-label={connectLabel} disabled={disabled || !onConnect} onClick={(event) => {
      event.currentTarget.focus();
      onConnect?.();
    }}>
    <Plus size={19} aria-hidden />
  </button>;

  return <details ref={menu} className="plugin-card-menu"
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && event.currentTarget.open) {
        event.preventDefault();
        event.currentTarget.open = false;
        disclosure.current?.focus();
      }
    }}>
    <summary ref={disclosure} className="plugin-icon-control" data-tooltip={manageLabel} aria-label={manageLabel}>
      <Ellipsis size={20} aria-hidden />
    </summary>
    <div className="plugin-card-menu-items" role="group" aria-label={manageLabel}>
      {onOpen && <button type="button" disabled={disabled || removing} onClick={() => choose(onOpen)}>
        <ExternalLink size={16} aria-hidden />{label('드라이브 열기', 'Open drive')}
      </button>}
      <button type="button" disabled={removing} onClick={() => choose(onManage)}>
        <Settings size={16} aria-hidden />{label('설정', 'Settings')}
      </button>
      {connectAnother && onConnect && <button type="button" disabled={disabled || removing} onClick={() => choose(onConnect)}>
        <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
      </button>}
      {!!removals?.length && <div className="plugin-card-menu-remove">
        {removals.map((target) => <button key={target.id} type="button" data-remove
          disabled={disabled || removing} onClick={() => choose(() => void removeConnection(target))}>
          <CircleMinus size={16} aria-hidden />
          {removals.length === 1 ? label('삭제', 'Remove connection') : label(`${target.name} 삭제`, `Remove ${target.name}`)}
        </button>)}
      </div>}
    </div>
  </details>;
}

export function PluginConnectDialog({ title, icon, busy, onClose, children }: {
  title: string;
  icon: ReactNode;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { label } = useDriveLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    titleRef.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return <dialog ref={dialog} className="plugin-connect-dialog" aria-labelledby={heading}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header>
      <span className="plugin-connect-logo" aria-hidden="true">{icon}</span>
      <h2 ref={titleRef} id={heading} tabIndex={-1}>{title}</h2>
      <PreviewCloseButton disabled={busy} aria-label={label('닫기', 'Close')}
        title={label('닫기', 'Close')} onClick={onClose} />
    </header>
    {children}
  </dialog>;
}

export function PluginConnectionProgress({ children }: { children: ReactNode }) {
  return <span className="plugin-connection-progress" role="status">
    <LoaderCircle size={16} aria-hidden />
    {children}
  </span>;
}

export function PluginConnectionRow({ icon, name, detail, status, onSettings }: {
  icon: ReactNode;
  name: string;
  detail: string;
  status?: string;
  onSettings: () => void;
}) {
  const { label } = useDriveLocale();
  return <button type="button" className="plugin-connection-row" onClick={onSettings}
    aria-description={status} aria-label={label(`${name} ${detail} 설정`, `Settings for ${name}, ${detail}`)}>
    <span className="plugin-connection-row-icon">{icon}</span>
    <span className="plugin-connection-row-copy">
      <strong>{name}</strong>
      <span>{detail}</span>
    </span>
    {status && <span className="plugin-connection-row-status">{status}</span>}
    <ChevronRight className="plugin-connection-chevron" size={18} aria-hidden />
  </button>;
}


export function PluginDirectoryEmpty({ message, action, onAction }: {
  message: string;
  action: string;
  onAction: () => void;
}) {
  return <div className="plugin-directory-empty">
    <p role="status"><UiMessage text={message}/></p>
    <button type="button" onClick={onAction}>{action}</button>
  </div>;
}
