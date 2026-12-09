import { LoadingImage } from '../../loading-image';
import { Download, ExternalLink } from 'lucide-react';
import plugin from '../../chatgpt-plugin.json';
import setting from '../../workspace-net-connect.webp';
import cibo from '../../search-cibo.webp';

export const metadata = { title: '서비스 소개 | Cibo Drive' };
export default function About() {
  return <article className="archive-about">
    <header className="archive-hero">
      <LoadingImage className="archive-photo" src={setting.src} width={setting.width} height={setting.height}
        alt="" fetchPriority="high" />
      <LoadingImage className="archive-character" src={cibo.src} width={cibo.width} height={cibo.height} alt="" />
      <div className="archive-intro">
        <h1>팀 문서를 찾고,<br />원문을 읽으세요</h1>
        <p>Cibo Drive는 사람과 AI 도구가 함께 쓰는 팀 문서함입니다.
          파일명이 기억나지 않을 때는 질문으로 근거 문단을 찾고 원문을 열어 확인하세요.</p>
        <div className="archive-actions">
          <a className="archive-button archive-primary" href="/">드라이브 열기</a>
          <a className="archive-button" href={`https://chatgpt.com/plugins/plugin_${plugin.appId}`}>ChatGPT에서 연결 <ExternalLink /></a>
        </div>
      </div>
    </header>
    <div className="archive-index">
      <section><h2>검색에서 원문까지</h2><p>검색 결과에 파일명과 출처가 함께 표시됩니다. PDF는 해당 페이지를, 전자책은 해당 챕터를 열어 답을 대조할 수 있습니다.</p></section>
      <section><h2>플러그인 설치 파일</h2><div><a className="archive-button archive-download" href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`} download><Download /> ZIP 다운로드 · {plugin.packageVersion}</a>
        <p className="archive-note">기존 ChatGPT 카드는 ‘새 버전 업로드’에서 이 파일을 선택하세요.</p></div></section>
      <section><h2>팀 공간 이용</h2><p>Google로 로그인한 뒤 팀 관리자가 계정과 공간 접근을 승인하면 이용할 수 있습니다. PDF·DOCX·PPTX·TXT·MD·EPUB 파일을 공간의 업로드 한도(기본 35 MiB)까지 보관합니다. ChatGPT와 Codex의 연결은 웹의 ‘MCP 연결’에서 해제할 수 있습니다.</p></section>
      <section><h2>운영 안내</h2><p>운영자 별칭은 키리(Killy)입니다. 팀 이용과 계정에 관한 문의는 가입을 안내한 팀 관리자에게 전달해 주세요.</p></section>
    </div>
  </article>;
}
