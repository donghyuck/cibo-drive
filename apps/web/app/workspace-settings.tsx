import { ArrowLeft, Tags, DatabaseBackup, ListChecks, Plug, SunMoon, UserRound, UsersRound } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';

export type SettingsPanel = 'profile' | 'theme' | 'mcp' | 'accounts' | 'document-types' | 'indexing' | 'backup';
const groups = [
  {label:'개인', items:[['profile','계정',UserRound],['theme','테마 설정',SunMoon]]},
  {label:'통합', items:[['mcp','AI 연결',Plug]]},
  {label:'운영관리', items:[['accounts','계정과 접근',UsersRound],['document-types','자료 유형',Tags],['indexing','색인과 사용량',ListChecks],['backup','백업과 복구',DatabaseBackup]]},
] as const;

export function WorkspaceSettings({panel, available, onSelect, onClose, children}: {
  panel: SettingsPanel;
  available: (panel: SettingsPanel) => boolean;
  onSelect: (panel: SettingsPanel) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <section className="workspace-settings" aria-labelledby="workspace-settings-title">
    <div className="settings-nav">
      <button type="button" onClick={onClose}><ArrowLeft size={17} aria-hidden />작업 공간으로 돌아가기</button>
      <h1 id="workspace-settings-title" ref={heading} tabIndex={-1}>설정</h1>
      <nav aria-label="설정 메뉴">
        {groups.map(group => {
          const items = group.items.filter(([key]) => available(key));
          return items.length ? <section key={group.label}>
            <h2>{group.label}</h2>
            {items.map(([key,label,Icon]) => <button key={key} aria-current={panel === key ? 'page' : undefined}
              onClick={() => onSelect(key)}><Icon size={17} aria-hidden />{label}</button>)}
          </section> : null;
        })}
      </nav>
    </div>
    <div className="settings-content">{children}</div>
  </section>;
}
