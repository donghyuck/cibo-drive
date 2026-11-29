import plugin from '../../chatgpt-plugin.json';
export const metadata = {title: '서비스 소개 | Cibo Drive'};
export default function About() {
  return <article>
    <h1>팀 문서에서 답을 찾고 원문을 확인하세요</h1>
    <p>Cibo Drive는 사람과 AI 도구가 함께 사용하는 팀 문서함입니다. 팀원이 올린 문서를 웹에서 정리하고, 파일명이 기억나지 않을 때는 질문으로 근거 문단을 찾을 수 있습니다.</p>
    <h2>검색에서 원문까지</h2>
    <p>검색 결과에는 파일명과 출처가 함께 표시됩니다. PDF는 해당 페이지를, 전자책은 해당 챕터를 열어 답을 대조할 수 있습니다. PDF·DOCX·TXT·MD·EPUB 파일을 파일당 30 MiB까지 보관합니다.</p>
    <h2>내 계정으로 연결하기</h2>
    <p>Google 계정으로 로그인한 뒤 팀 관리자가 계정과 공간 접근을 승인하면 이용할 수 있습니다. ChatGPT와 Codex는 사용자가 승인한 연결 권한 안에서 동작합니다. 웹의 ‘MCP 연결’에서 각 연결을 해제할 수 있습니다.</p>
    <p><a href="/">팀 문서 공간 열기</a> · <a href={`https://chatgpt.com/plugins/plugin_${plugin.appId}`}>ChatGPT에서 연결</a></p>
    <h2>플러그인 설치 파일</h2>
    <p>ChatGPT에서 기존 카드를 업데이트할 때는 카드의 ‘새 버전 업로드’에서 아래 ZIP 파일을 선택하세요.</p>
    <p><a href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`} download>플러그인 ZIP 다운로드 · {plugin.packageVersion}</a></p>
    <h2>운영 안내</h2>
    <p>운영자 별칭은 키리(Killy)입니다. 팀 이용과 계정에 관한 문의는 가입을 안내한 팀 관리자에게 전달해 주세요.</p>
  </article>;
}
