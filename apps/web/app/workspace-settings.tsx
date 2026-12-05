import { ArrowLeft, Database, Languages, Tags, DatabaseBackup, ListChecks, Plug, SunMoon, UserRound, UsersRound } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useDriveLocale } from './drive-language';

export type SettingsPanel = 'profile' | 'theme' | 'language' | 'mcp' | 'accounts' | 'document-types' | 'indexing' | 'storage' | 'team-storage' | 'team-indexing' | 'backup';
const groups = [
  {label:['개인','Personal'], items:[
    ['profile','계정','Account',UserRound],
    ['theme','테마 설정','Appearance',SunMoon],
    ['language','언어','Language',Languages],
  ]},
  {label:['통합','Integrations'], items:[['mcp','AI 연결','AI connections',Plug]]},
  {label:['팀 관리','Team administration'], items:[
    ['team-storage','팀 저장소 연결','Team storage connections',Database],
    ['team-indexing','팀 색인 현황','Team indexing status',ListChecks],
  ]},
  {label:['운영관리','Administration'], items:[
    ['accounts','계정과 접근','Accounts and access',UsersRound],
    ['document-types','자료 유형','Document types',Tags],
    ['indexing','색인과 사용량','Indexing and usage',ListChecks],
    ['storage','저장소 연결','Storage connections',Database],
    ['backup','백업과 복구','Backup and recovery',DatabaseBackup],
  ]},
] as const;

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
  return <section className="workspace-settings" aria-labelledby="workspace-settings-title">
    <div className="settings-nav">
      <button type="button" onClick={onClose}><ArrowLeft size={17} aria-hidden />{label('작업 공간으로 돌아가기','Back to workspace')}</button>
      <h1 id="workspace-settings-title" ref={heading} tabIndex={-1}>{label('설정','Settings')}</h1>
      <nav aria-label={label('설정 메뉴','Settings menu')}>
        {groups.map(group => {
          const items = group.items.filter(([key]) => available(key));
          return items.length ? <section key={group.label[0]}>
            <h2>{label(group.label[0],group.label[1])}</h2>
            {items.map(([key,korean,english,Icon]) => <button key={key} aria-current={panel === key ? 'page' : undefined}
              onClick={() => onSelect(key)}><Icon size={17} aria-hidden />{label(korean,english)}</button>)}
          </section> : null;
        })}
      </nav>
    </div>
    <div className="settings-content">{children}</div>
  </section>;
}
