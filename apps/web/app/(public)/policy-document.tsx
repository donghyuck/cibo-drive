import type { ReactNode } from 'react';

export function PolicyDocument({ title, introduction, sections }: {
  title: string;
  introduction: string;
  sections: { id: string; title: string; body: ReactNode }[];
}) {
  return <article className="archive-policy">
    <header className="policy-heading">
      <h1>{title}</h1>
      <p className="policy-date">게시일 <time dateTime="2026-11-29">2026년 11월 29일</time></p>
      <p>{introduction}</p>
    </header>
    <div className="policy-layout">
      <nav className="policy-contents" aria-label="문서 목차">
        <strong>목차</strong>
        {sections.map(section => <a href={`#${section.id}`} key={section.id}>{section.title}</a>)}
      </nav>
      <div className="policy-sections">
        {sections.map(section => <section key={section.id} id={section.id}>
          <h2>{section.title}</h2>{section.body}
        </section>)}
      </div>
    </div>
  </article>;
}
