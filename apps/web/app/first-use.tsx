import { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, Clock3, Database, Plug, RefreshCw } from 'lucide-react';
import { useDriveLocale } from './drive-language';

type ApprovalResult = {status: 'pending' | 'active' | 'suspended'; space_id: number | null};

export function ApprovalNotice({ email, check, rejectConnection, rejecting=false }: {email:string; check:()=>Promise<ApprovalResult | undefined>;rejectConnection?:()=>void;rejecting?:boolean}) {
  const {label,language} = useDriveLocale();
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date>();
  const [error, setError] = useState('');
  async function confirm() {
    setChecking(true);
    setError('');
    try {
      const result = await check();
      if (result) setCheckedAt(new Date());
    } catch (error) {
      setError((error as Error).message);
    } finally { setChecking(false); }
  }
  return <section className="welcome approval-welcome" aria-labelledby="approval-title">
    <header className="approval-banner">
      <h1 id="approval-title">{label('관리자 승인 대기','Awaiting administrator approval')}</h1>
    </header>
    <div className="approval-details">
      <div className="approval-progress"><span><CheckCircle2 size={18}/>{label('로그인 완료','Signed in')}</span><span><Clock3 size={18}/>{label('관리자 검토 중','Under review')}</span></div>
      <p>{label('가입 요청이 접수되었습니다. 관리자가 계정을 승인하면 개인 저장소와 메일 등을 이용할 수 있습니다. 팀 드라이브와 AI 팀 문서 검색은 별도의 팀 공간 및 드라이브 권한이 필요합니다.','Your request has been received. Once approved, you can use personal storage and mail. Team drives and AI team search require separate workspace and drive permissions.')}</p>
      <p className="approval-email">{email}</p>
      <div className="approval-check"><button type="button" className="primary" disabled={checking||rejecting} onClick={()=>void confirm()}><RefreshCw size={16} aria-hidden/>{checking?label('상태 확인 중…','Checking…'):label('승인 상태 확인','Check approval status')}</button>
        <p role="status">{checking?label('서버에서 최신 승인 상태를 확인하고 있습니다.','Checking the latest approval status.') : checkedAt ? `${label('아직 관리자 승인 대기 중입니다.','Still awaiting administrator approval.')} · ${label('확인','Checked')} ${checkedAt.toLocaleTimeString(language)}` : label('승인 여부를 언제든지 다시 확인할 수 있습니다.','You can check your approval status at any time.')}</p></div>
      {rejectConnection&&<p><button type="button" disabled={checking||rejecting} onClick={rejectConnection}>{rejecting?label('연결 요청 취소 중…','Canceling connection…'):label('연결 요청 거부','Decline connection request')}</button></p>}
      {error&&<p role="alert">{label('승인 상태를 확인하지 못했습니다. 다시 시도해 주세요.','Could not check approval. Please try again.')} {error}</p>}
      <h2>{label('승인되면 이렇게 시작하세요','After approval')}</h2>
      <ol><li>{label('팀 드라이브 권한이 있으면 허용된 자료를 확인하세요.','If you have team drive access, open Drive to find authorized files.')}</li><li>{label('팀 공간 권한을 받은 경우 설정의 AI Agent 연결에서 ChatGPT를 연결하세요.','With team access, connect ChatGPT in Settings → AI Agent connections.')}</li><li>{label('필요하면 플러그인에서 개인 저장소나 메일을 연결하세요.','Optionally connect personal storage or mail in Plugins.')}</li></ol>
      <p className="first-use-muted">{label('승인이 지연되면 위 이메일 주소로 가입했다는 사실을 팀 관리자에게 알려주세요.','If approval is delayed, tell your team administrator which email you used.')}</p>
    </div>
  </section>;
}

export function GettingStarted({accountId, hasTeam, openTeam, openAgent, openPlugins}: {
  accountId:string;hasTeam:boolean;openTeam?:()=>void;openAgent:()=>void;openPlugins:()=>void;
}) {
  const {label} = useDriveLocale();
  const key = 'cibo-start-guide-v1:'+accountId;
  const [collapsed,setCollapsed] = useState<boolean>();
  useEffect(()=>{try{setCollapsed(localStorage.getItem(key)==='closed')}catch{setCollapsed(false)}},[key]);
  function toggle(next:boolean) {setCollapsed(next);try{localStorage.setItem(key,next?'closed':'open')}catch{}}
  if(collapsed===undefined)return null;
  return <section className="getting-started" aria-label={label('처음 사용하기','Getting started')}>
    <header><div><h2>{label('처음 사용하기','Getting started')}</h2>{!collapsed&&<p>{label('업무 자료를 찾고 AI에서 활용할 수 있도록 연결해 보세요.','Explore your documents and connect an AI assistant.')}</p>}</div><button type="button" aria-expanded={!collapsed} onClick={()=>toggle(!collapsed)}>{collapsed?label('안내 열기','Show guide'):label('안내 접기','Hide guide')}</button></header>
    {!collapsed&&<div className="first-use-steps">
      {openTeam&&<article><Database size={20} aria-hidden/><h3>{label('팀 자료 확인','Explore team files')}</h3><p>{label('관리자가 허용한 팀 드라이브에서 문서를 열어 보세요.','Open a document in your authorized team drive.')}</p><button type="button" onClick={openTeam}>{label('팀 드라이브 열기','Open team drive')}<ArrowRight size={15}/></button></article>}
      <article><Plug size={20} aria-hidden/><h3>{label('ChatGPT 연결','Connect ChatGPT')}</h3><p>{hasTeam?label('ChatGPT에서 파일명 없이 질문하고 근거와 원문을 확인하세요.','Ask questions in ChatGPT and open cited documents.'):label('팀 문서 검색이 필요하면 관리자에게 팀 공간 및 드라이브 읽기 권한을 요청하세요.','Team workspace access is needed to search team documents.')}</p><button type="button" onClick={openAgent}>{label('AI Agent 연결 안내','AI connection guide')}<ArrowRight size={15}/></button></article>
      <article><CheckCircle2 size={20} aria-hidden/><h3>{label('개인 업무 연결 (선택)','Connect personal apps (optional)')}</h3><p>{label('개인 드라이브, 메일, GitLab 또는 SVN을 필요에 따라 연결하세요.','Connect personal drives, mail, GitLab or SVN as needed.')}</p><button type="button" onClick={openPlugins}>{label('플러그인 찾아보기','Browse plugins')}<ArrowRight size={15}/></button></article>
    </div>}
  </section>;
}
