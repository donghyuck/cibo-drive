import Link from 'next/link';
import { LoadingImage } from '../../src/shared/ui/loading-image';
import type { ReactNode } from 'react';
import { PublicNavigation } from './public-navigation';
import { PublicTheme } from './public-theme';
import { UiText } from '../../src/shared/i18n/drive-language';
import './public.css';

export default function PublicLayout({ children }: { children: ReactNode }) {
  return <PublicTheme>
    <a className="archive-skip" href="#public-content"><UiText id="public.skip"/></a>
    <header className="archive-rail">
      <Link className="public-brand" href="/about">
        <LoadingImage src="/icon.png" alt="" width="52" height="52" />
        <span>Cibo Drive</span>
      </Link>
      <PublicNavigation />
    </header>
    <main id="public-content" className="public-document">{children}</main>
  </PublicTheme>;
}
