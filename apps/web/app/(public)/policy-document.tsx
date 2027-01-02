'use client';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../src/shared/i18n/drive-language';
import {ListTree} from 'lucide-react';
import type { ReactNode } from 'react';

export function PolicyDocument({ title, introduction, sections, showDate=true }: {
  showDate?: boolean;
  title: ReactNode;
  introduction: ReactNode;
  sections: { id: string; title: ReactNode; body: ReactNode }[];
}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  return <article className="archive-policy">
    <header className="policy-heading">
      <h1>{title}</h1>
      {showDate && <p className="policy-date"><LocalizedUiText id="policy.updated"/> <time dateTime="2026-12-29"><LocalizedUiText id="policy.date"/></time></p>}
      <p>{introduction}</p>
    </header>
    <div className="policy-layout">
      <nav className="policy-contents" aria-label={localizedUi("ui.document-contents")}>
        <strong><LocalizedUiText id="ui.contents"/></strong>
        {sections.map(section => <a href={`#${section.id}`} key={section.id}>{typeof section.title==='string'?localize(section.title):section.title}</a>)}
      </nav>
      <div className="policy-sections">
        {sections.map(section => <section key={section.id} id={section.id}>
          <h2>{typeof section.title==='string'?localize(section.title):section.title}</h2>{section.body}
        </section>)}
      </div>
    </div>
  </article>;
}
