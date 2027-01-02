'use client';

import {useState} from 'react';
import {websiteURL} from '../../../app/chatgpt-plugin.json';
import '../../../app/chatgpt-web-guide.css';
import {Copy, Download, ExternalLink} from 'lucide-react';
import {useDriveLocale} from '../../shared/i18n/drive-language';

export function ChatGPTWebGuide({expanded=false}:{expanded?:boolean}) {
  const {label}=useDriveLocale();
  const origin = new URL(websiteURL).origin;
  const [notice,setNotice]=useState('');
  async function copy(title:string,value:string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(label(title+' 복사 완료',title+' copied'));
    } catch {
      setNotice(label('값을 선택해 직접 복사하세요.','Select the value and copy it manually.'));
    }
  }
  const field=(title:string,value:string)=><div className="mcp-guide-field">
    <dt>{title}</dt>
    <dd><code>{value}</code><button type="button" disabled={!value} aria-label={label(title+' 복사','Copy '+title)} onClick={()=>void copy(title,value)}><Copy size={15}/>{label('복사','Copy')}</button></dd>
  </div>;
  return <details className="web-mcp-help" open={expanded}>
    <summary>{label('ChatGPT 웹에서 MCP 등록하기', 'Set up MCP on ChatGPT web')}</summary>
    <p>{label('MCP는 ChatGPT가 Cibo Drive에 자료를 요청하는 통로입니다. 처음에 한 번만 등록하세요. ZIP 파일은 필요 없습니다. 이미 연결했다면 새 채팅에서 @를 누르고 등록한 이름을 고르세요.', 'MCP lets ChatGPT ask Cibo Drive for information. Set it up once. Skip the ZIP. Already connected? Type @ in a new chat and choose the name you registered.')}</p>
    <ol>
      <li><a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">{label('ChatGPT 플러그인','ChatGPT Plugins')} <ExternalLink size={14}/></a>{label('에서 ＋ → 사용자 지정 MCP 서버 추가를 누르세요. 이 메뉴가 없으면 계정 또는 회사 설정을 확인하세요.', ' → + → Add custom MCP server. If missing, check your account or workspace settings.')}</li>
      <li>{label('아이콘을 넣고 싶다면 아래 그림을 내려받으세요. 등록 화면의 아이콘 옆 ＋를 누르고 저장한 PNG 파일을 고르세요. 건너뛰어도 됩니다.', 'Optional icon. Download the image below. Select + beside Icon and choose the saved PNG. You can skip this step.')}
        <a className="mcp-icon-link" href="/icon.png" download="cibo-drive.png"><img src="/icon.png" width={36} height={36} alt=""/><span>{label('Cibo Drive 아이콘 다운로드','Download the Cibo Drive icon')}<small>PNG · 256 × 256 px · 2.8 KB</small></span><Download size={17}/></a>
      </li>
      <li>{label('아래 내용을 차례로 입력하세요. 연결은 ‘서버 URL’을 고르세요. 인증은 ‘OAuth’를 선택하세요.', 'Fill in the fields below. For Connection, select Server URL. For Authentication, select OAuth.')}
        <dl>
          {field(label('이름','Name'),'cibo-drive')}
          {field(label('설명 (선택 사항)','Description (optional)'),label('허용한 팀 문서를 검색하고 원문을 확인합니다.','Search authorized team documents and view sources.'))}
          {field(label('연결 · 서버 URL','Connection · Server URL'),origin+'/api/mcp')}
        </dl>
      </li>
      <li>{label('‘고급 OAuth 설정’을 여세요. 등록 방식은 ‘사용자 정의 OAuth 클라이언트’를 고르세요. 시크릿 칸은 비우고 토큰 인증 방식은 none으로 두세요.', 'Open Advanced OAuth settings and select a custom OAuth client. Leave the secret empty and set token authentication to none.')}
        <dl>
          {field(label('OAuth 클라이언트 ID','OAuth client ID'),'cibo-chatgpt')}
        </dl>
        <p><strong>{label('기본 권한 범위','Default scopes')}</strong> · {label('일반 계정으로 모든 기능을 쓸 예정이라면 11개가 체크된 상태로 두세요. 문서 검색만 한다면 documents:read만 남기세요. 체크한 권한은 연결할 때 함께 요청될 수 있습니다. 체크만으로 권한이 승인되지는 않습니다.', 'For a regular account using all features, leave all 11 boxes selected. For document search alone, keep only documents:read. ChatGPT may request the selected permissions together. Checking the boxes does not grant access.')}</p>
        <dl>
          {field(label('필수 권한 범위','Required scopes'),'documents:read')}
        </dl>
        <p>{label('필수 권한 범위는 로그인할 때마다 요청합니다. 위의 값 한 개만 입력하세요.', 'Required scopes are requested every time you sign in. Enter only the value above.')}</p>
        <p><strong>{label('OAuth 엔드포인트','OAuth endpoints')}</strong> · {label('자동으로 채워진 주소는 그대로 두세요. OpenID 지원은 꺼진 상태로 두세요.', 'Keep the detected addresses. Leave OpenID support off.')}</p>
        <details><summary>{label('자동으로 주소가 채워지지 않을 때','If automatic discovery is unavailable')}</summary><dl>
          {field(label('인증 URL','Authorization URL'),origin+'/api/oauth/authorize')}
          {field(label('토큰 URL','Token URL'),origin+'/api/oauth/token')}
          {field(label('등록 URL','Registration URL'),origin+'/api/oauth/register')}
          {field(label('권한 부여 서버 기본 URL','Authorization server base'),origin)}
          {field(label('리소스','Resource'),origin+'/api/mcp')}
        </dl></details>
      </li>
    </ol>
    {notice && <p role="status">{notice}</p>}
    <ol start={5}>
      <li>{label('서버 주소와 주의 사항을 읽으세요. 동의하면 ‘이해했으며 계속 진행하겠습니다’에 체크하고 ‘플러그인으로 생성’을 누르세요. ‘계속’ 또는 ‘연결’을 누르면 Cibo Drive 로그인 화면이 열립니다. 이미 로그인했다면 바로 권한 승인 화면이 나올 수 있습니다.', 'Check the address and read the warning. If you agree, check the box and select Create as a plugin. Choose Continue or Connect to sign in to Cibo Drive. If already signed in, you may see the consent page directly.')}</li>
      <li>{label('내 계정과 팀 이름을 확인하세요. 필요한 권한만 선택하세요. 모두 필요하면 ‘요청 권한 모두 선택’을 체크하세요. 원본 다운로드는 따로 선택합니다. 내용을 확인한 뒤 ‘연결 승인’을 누르세요. 원하지 않는 권한이 필수로 표시되면 취소하고 기본 권한 범위를 줄인 뒤 다시 연결하세요.', 'Check your account and team. Choose only what you need, or use “Select all requested permissions” if you need all of them. Choose original downloads separately. Review your choices and select Approve connection. If an unwanted permission is required, cancel, reduce the default scopes and reconnect.')}</li>
      <li><strong>{label('‘Primary’가 보이나요?', 'What does “Primary” mean?')}</strong> {label('‘Primary 연결이 완료되었습니다’에서 Primary는 ChatGPT가 연결에 붙인 기본 별명입니다. 그대로 사용해도 됩니다.', 'Primary is the default nickname ChatGPT gives your connection. You can keep it.')}
        <p>{label('별명을 바꾸려면 ChatGPT 설정에서 플러그인을 열고, 등록한 앱(예: cibo-drive)을 선택하세요. ‘연결된 계정’에서 Primary가 표시된 계정 이름을 누르세요. ‘별명’ 칸에 ‘회사 자료’나 ‘개인 자료’처럼 알아보기 쉬운 이름을 입력하고 ‘저장’을 누르세요. 별명을 바꿔도 로그인한 계정과 승인한 권한은 그대로입니다.', 'To rename it, open Plugins in ChatGPT settings and select your app (for example, cibo-drive). Under Connected accounts, click the account name marked Primary. Enter a nickname such as Work or Personal and select Save. Your account and permissions stay the same.')}</p>
      </li>
      <li>{label('새 채팅에서 @를 누르고 cibo-drive를 고른 뒤 “내 연결 상태와 사용할 수 있는 서비스만 알려 줘. 파일은 열지 마.”라고 물어보세요.', 'In a new chat, type @, choose Cibo Drive and ask “List my connections and available services without opening any files.”')}</li>
    </ol>
    <p>{label('메일이나 개인 폴더를 쓰려면 먼저 Cibo Drive의 플러그인 → 내 연결에서 사용할 계정과 폴더를 연결하세요. 메일을 읽을 때는 읽기만 허용하세요. 메일을 보내거나 파일을 바꾸는 권한까지 줄 필요는 없습니다.', 'For mail or personal files, first add your account or folder in Cibo Drive under Plugins → My connections. Reading mail only needs read permission. Leave sending and file changes off.')}</p>
    <p>{label('등록한 항목은 ChatGPT의 플러그인 목록에서 찾을 수 있습니다. 연결이 끊기면 같은 항목에서 다시 연결하세요. 데스크톱 전용 ZIP은 웹 연결과 따로 사용합니다.', 'Find your entry under Plugins in ChatGPT. Reconnect from that entry if needed. A desktop-only ZIP is separate from the web connection.')}</p>
    <details><summary>{label('Atlas 심사 전용 안내','Atlas reviewer instructions')}</summary>
        <p><strong>{label('Atlas 리뷰어 계정','Atlas reviewer account')}</strong> · {label('기본 권한 범위에서 documents:read만 체크하세요. 데모에서 지원하지 않는 권한까지 요청하면 연결이 거절될 수 있습니다.', 'Select only documents:read in Default scopes. Requests for permissions outside the demo can fail.')}</p>
    <p><strong>{label('리뷰어로 시험할 때만','For reviewers only')}</strong> · {label('같은 브라우저에서 먼저 ', 'In this browser, first ')}<a href="/api/oauth/reviewer" target="_blank" rel="noopener noreferrer">{label('Atlas 데모에 로그인','sign in to the Atlas demo')}</a>{label('한 뒤 ChatGPT로 돌아오세요. 승인 화면에 Atlas 대신 개인 계정이 보이면 승인하지 마세요.', ', then return to ChatGPT. Stop if you see a personal account instead of Atlas.')}</p>
    </details>
  </details>;
}
