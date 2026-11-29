import type { ReactNode } from 'react';
import './public.css';

export default function PublicLayout({ children }: { children: ReactNode }) {
  return <div className="public-site">
    <header><a className="public-brand" href="/about"><img src="/icon.png" alt="" width="38" height="38" />Cibo Drive</a>
      <a href="/">드라이브 열기</a></header>
    <main className="public-document">{children}</main>
    <footer><nav aria-label="서비스 안내"><a href="/about">서비스 소개</a><a href="/terms">서비스 이용약관</a><a href="/privacy">개인정보 처리방침</a></nav></footer>
  </div>;
}
