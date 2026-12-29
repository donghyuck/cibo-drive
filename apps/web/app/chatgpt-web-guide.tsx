'use client';

import {useEffect, useState} from 'react';
import {Copy, ExternalLink} from 'lucide-react';
import {useDriveLocale} from './drive-language';

export function ChatGPTWebGuide() {
  const {label}=useDriveLocale();
  const [origin,setOrigin]=useState('');
  const [notice,setNotice]=useState('');
  useEffect(()=>setOrigin(location.origin),[]);
  async function copy(title:string,value:string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(label(title+' 복사 완료',title+' copied'));
    } catch {
      setNotice(label('값을 선택해 직접 복사하세요.','Select the value and copy it manually.'));
    }
  }
  return <details className="web-mcp-help">
    <summary>{label('ChatGPT 웹에서 로그인 창이 열리지 않나요?', 'No sign-in window in ChatGPT web?')}</summary>
    <p>{label('먼저 브라우저에 뜬 앱 열기 알림을 닫고 팝업 차단 여부를 확인하세요. 데스크톱 전용으로 표시되면 웹에서 실행할 수 없습니다. 연결 버튼이 없을 때만 아래 수동 연결 방법을 확인하세요.', 'Dismiss any desktop launch prompt and check for blocked pop-ups. Desktop-only plugins cannot run on the web. Use the manual setup below only if Connect is missing.')}</p>
    <ol>
      <li><a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">{label('ChatGPT 플러그인','ChatGPT Plugins')} <ExternalLink size={14}/></a>{label('에서 추가(+) → 사용자 지정 MCP 서버 추가를 선택하세요. 이 메뉴가 없다면 해당 계정에서는 이 방법을 사용할 수 없습니다.', ' → Add (+) → Add custom MCP server. This method requires that menu on your account.')}</li>
      <li>{label('이름에 Cibo Drive를 입력하세요. 아래 서버 URL을 붙여 넣고 인증은 OAuth를 선택하세요.', 'Name it Cibo Drive. Paste the server URL below and select OAuth.')}</li>
      <li>{label('고급 OAuth 설정에서 사용자 정의 OAuth 클라이언트를 선택하세요. 아래 ID와 기본 권한 범위를 입력하고 시크릿은 비워 두세요. API 키는 필요하지 않습니다.', 'In Advanced OAuth settings, choose a custom OAuth client. Enter the ID and base scope below. Leave the client secret blank. No API key is needed.')}</li>
    </ol>
    <dl>{[
      [label('서버 URL','Server URL'),origin && origin+'/api/mcp'],
      [label('OAuth 클라이언트 ID','OAuth client ID'),'cibo-chatgpt'],
      [label('기본 권한 범위','Base scope'),'documents:read'],
    ].map(([title,value])=><div key={title}>
      <dt>{title}</dt>
      <dd><code>{value}</code><button type="button" disabled={!value} aria-label={label(title+' 복사','Copy '+title)} onClick={()=>void copy(title,value)}><Copy size={15}/>{label('복사','Copy')}</button></dd>
    </div>)}</dl>
    {notice && <p role="status">{notice}</p>}
    <p>{label('서버 주소와 요청 권한을 확인하고 ‘플러그인으로 생성’을 누르세요. Cibo Drive에 가입한 Google 계정으로 로그인한 뒤 읽기를 승인하세요.', 'Check the URL and permissions, then choose Create as a plugin. Sign in with the Google account you use for Cibo Drive and approve read access.')}</p>
    <p>{label('연결 확인 예시 — “Cibo Drive에서 내가 볼 수 있는 폴더를 알려줘.” 팀 공간이 없다면 연결 상태를 확인하세요. 개인 GitLab 조회에는 repository:read, 메일 조회에는 mail:read 범위를 추가하고 승인하세요.', 'Try “List the folders I can access in Cibo Drive.” Without a team workspace, check your connection status. Add and approve repository:read for GitLab or mail:read for email.')}</p>
  </details>;
}
