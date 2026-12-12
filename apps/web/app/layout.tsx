import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './theme.css';
import './style.css';
import './drive-interface.css';
import './workspace-controls.css';
import './workspace-redesign.css';

import './team-documents.css';
import './plugin-directory.css';
import './content-preview.css';
import './segmented-control.css';
import './choice-menu.css';

export const metadata: Metadata = {
  title: 'Cibo Drive',
  description: '사람과 AI 에이전트가 함께 쓰는 팀 파일 저장소',
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="ko"><body>{children}</body></html>;
}
