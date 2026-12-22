'use client';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../drive-language';
import type { ReactNode } from 'react';

export function PolicyDocument({ title, introduction, sections }: {
  title: ReactNode;
  introduction: ReactNode;
  sections: { id: string; title: string; body: ReactNode }[];
}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  return <article className="archive-policy">
    <header className="policy-heading">
      <h1>{title}</h1>
      <p className="policy-date"><LocalizedUiText id="ui.published"/> <time dateTime="2026-11-29"><LocalizedUiText id="ui.november-29-2026"/></time></p>
      <p>{introduction}</p>
    </header>
    <div className="policy-layout">
      <nav className="policy-contents" aria-label={localizedUi("ui.document-contents")}>
        <strong><LocalizedUiText id="ui.contents"/></strong>
        {sections.map(section => <a href={`#${section.id}`} key={section.id}>{localize(section.title)}</a>)}
      </nav>
      <div className="policy-sections">
        {sections.map(section => <section key={section.id} id={section.id}>
          <h2>{localize(section.title)}</h2>{section.body}
        </section>)}
      </div>
    </div>
  </article>;
}
