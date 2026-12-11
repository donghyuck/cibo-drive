import {CloseButton} from './workspace-buttons';
import { Database, Languages, Tags, DatabaseBackup, ListChecks, Plug, SunMoon, UserRound, UsersRound } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useDriveLocale } from './drive-language';

export type SettingsPanel = 'plugins' | 'profile' | 'theme' | 'language' | 'mcp' | 'accounts' | 'document-types' | 'indexing' | 'storage' | 'team-storage' | 'team-indexing' | 'backup' | 'svn-access';
const groups = [
  {label:['개인 설정','Personal settings'], items:[
    [['profile'],'계정','Account',UserRound],
    [['theme'],'테마 설정','Appearance',SunMoon],
    [['language'],'언어','Language',Languages],
    [['mcp'],'AI 연결','AI connections',Plug],
  ]},
  {label:['운영관리','Administration'], items:[
    [['accounts'],'사용자 및 권한','Users and permissions',UsersRound],
    [['team-storage','storage'],'저장소','Storage',Database],
    [['document-types'],'자료 유형','Document types',Tags],
    [['team-indexing','indexing'],'색인 및 사용량','Indexing and usage',ListChecks],
    [['svn-access'],'SVN 허용 경로','Allowed SVN paths',Plug],
    [['backup'],'백업 및 복구','Backup and recovery',DatabaseBackup],
  ]},
] as const;

const scopeNames = {
  'team-storage': ['팀 저장소','Team storage'],
  storage: ['시스템 저장소','System storage'],
  'team-indexing': ['팀 색인','Team indexing'],
  indexing: ['시스템 색인 및 사용량','System indexing and usage'],
} as const;

export function WorkspaceSettings({panel, available, onSelect, onClose, children}: {
  panel: SettingsPanel;
  available: (panel: SettingsPanel) => boolean;
  onSelect: (panel: SettingsPanel) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const {label} = useDriveLocale();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const operations = groups[1].items.find(([panels]) => panels.some(key => key === panel));
  const unifiedOperations = Boolean(operations);
  const activeItem = operations ?? groups[0].items.find(([panels]) => panels.some(key => key === panel));
  const scopes = activeItem?.[0].flatMap(key => key in scopeNames && available(key)
    ? [{key, name: scopeNames[key as keyof typeof scopeNames]}] : []) ?? [];
  return <section className="workspace-settings workspace-settings-frame" aria-labelledby="workspace-settings-title">
    <header className="settings-frame-header">
      <h1 id="workspace-settings-title" ref={heading} tabIndex={-1}>{label('설정','Settings')}</h1>
      <CloseButton onClick={onClose} label={label('작업 공간으로 돌아가기','Back to workspace')} />
    </header>
    <div className="settings-nav">
      <nav aria-label={label('설정 메뉴','Settings menu')}>
        {groups.map(group => {
          const items = group.items.flatMap(([panels, korean, english, Icon]) => {
            const destination = panels.find(available);
            return destination ? [{destination, korean, english, Icon, current:panels.some(key => key === panel)}] : [];
          });
          return items.length ? <section key={group.label[0]}>
            <h2>{label(group.label[0],group.label[1])}</h2>
            {items.map(({destination,korean,english,Icon,current}) => <button key={destination} type="button"
              aria-current={current ? 'page' : undefined} onClick={() => { if (!current) onSelect(destination); }}>
              <Icon size={17} aria-hidden />{label(korean,english)}
            </button>)}
          </section> : null;
        })}
      </nav>
    </div>
    <div className="settings-content" data-operations={unifiedOperations || undefined}>
      {(unifiedOperations || scopes.length > 0) && activeItem && <header className="settings-scope">
        <h2>{label(activeItem[1],activeItem[2])}</h2>
        {scopes.length > 1
          ? <div className="settings-scope-control" role="group" aria-label={label('관리 범위','Administration scope')}>
              {scopes.map(({key,name}) => <button key={key} type="button" aria-pressed={panel === key}
                onClick={() => { if (panel !== key) onSelect(key); }}>{label(name[0],name[1])}</button>)}
            </div>
          : scopes[0] && <p>{label(scopes[0].name[0],scopes[0].name[1])}</p>}
      </header>}
      {children}
    </div>
  </section>;
}
