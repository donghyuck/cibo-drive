import Script from 'next/script';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { LanguageProvider } from '../src/shared/i18n/drive-language';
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
import './home-controls.css';
import '../public/ui-foundations.css';
import './ui-system.css';
import './assistant-guide.css';
import './collections.css';
import './oauth-consent.css';
import {DriveTooltips} from '../src/features/workspace/drive-tooltips';

export const metadata: Metadata = {
  title: 'Cibo Drive',
  description: '사람과 AI 에이전트가 함께 쓰는 팀 파일 저장소',
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body><Script src="/ui-font.js" strategy="afterInteractive"/><LanguageProvider><DriveTooltips/>{children}</LanguageProvider></body></html>;
}
