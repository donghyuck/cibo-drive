import { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, Clock3, Database, Plug, RefreshCw, X, BookOpen } from 'lucide-react';
import { useDriveLocale } from './drive-language';
import {IconButton} from './ui-controls';
import {post} from './drive-api';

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

export const onboardingKey=(accountId:string)=>'cibo-onboarding-v2:'+accountId;
export function GettingStarted({accountId, eligible, hasTeam, openTeam, openAgent, openPlugins}: {
  accountId:string;eligible:boolean;hasTeam:boolean;openTeam?:()=>void;openAgent:()=>void;openPlugins:()=>void;
}) {
  const {label} = useDriveLocale();
  const key = onboardingKey(accountId);
  const [state,setState] = useState<'open'|'minimized'|'dismissed'>('dismissed');
  useEffect(()=>{
    let saved:string|null=null;try{saved=sessionStorage.getItem(key)}catch{}
    if(saved==='dismissed'||saved==='minimized'||saved==='open'){setState(saved);return;}
    if(!eligible){setState('dismissed');return;}
    setState('open');try{sessionStorage.setItem(key,'open')}catch{}
    void post('onboarding/seen',{}).catch(()=>{ /* The next eligible visit can retry. */ });
  },[key,eligible]);
  function choose(next:'open'|'minimized'|'dismissed') {
    setState(next);try{sessionStorage.setItem(key,next)}catch{}
    if(next==='dismissed')void post('onboarding/seen',{}).catch(()=>{});
  }
  if(state==='dismissed')return null;
  if(state==='minimized')return <div className="getting-started-minimized"><button type="button" onClick={()=>choose('open')}><BookOpen size={16}/>{label('처음 사용하기 다시 보기','Show getting started')}</button></div>;
  return <section className="getting-started" aria-label={label('처음 사용하기','Getting started')}>
    <header><div><h2>{label('처음 사용하기','Getting started')}</h2><p>{hasTeam?label('팀 자료를 확인하고 어시스턴트를 연결해 보세요.','Explore team files and connect an assistant.'):label('아래 서비스 중 하나를 선택하세요. 연결한 폴더는 개인 드라이브에서, 메일과 GitLab은 플러그인에서 확인할 수 있어요.','Choose a service below. Find your folders in Personal drives and your mail and GitLab accounts in Plugins.')}</p></div><IconButton className="onboarding-close" label={label('안내 닫기','Close guide')} onClick={()=>choose('minimized')}><X size={20} aria-hidden/></IconButton></header>
    {hasTeam && <div className="first-use-steps">
      {openTeam&&<article><Database size={20} aria-hidden/><h3>{label('팀 자료 확인','Explore team files')}</h3><p>{label('관리자가 허용한 팀 드라이브에서 문서를 열어 보세요.','Open a document in your authorized team drive.')}</p><button type="button" onClick={openTeam}>{label('팀 드라이브 열기','Open team drive')}<ArrowRight size={15}/></button></article>}
      <article><Plug size={20} aria-hidden/><h3>{label('어시스턴트 연결','Connect an assistant')}</h3><p>{label('파일명 없이 질문하고 답변의 근거와 원문을 확인하세요.','Ask a question without a filename and check the cited sources.')}</p><button type="button" onClick={openAgent}>{label('AI Agent 연결 안내','AI connection guide')}<ArrowRight size={15}/></button></article>
      <article><CheckCircle2 size={20} aria-hidden/><h3>{label('개인 업무 연결 (선택)','Connect personal apps (optional)')}</h3><p>{label('개인 드라이브, 메일, GitLab 또는 SVN을 필요에 따라 연결하세요.','Connect personal drives, mail, GitLab or SVN as needed.')}</p><button type="button" onClick={openPlugins}>{label('플러그인 찾아보기','Browse plugins')}<ArrowRight size={15}/></button></article>
    </div>}
    <footer className="onboarding-footer"><button type="button" onClick={()=>choose('dismissed')}>{label('다음부터 보지 않기','Do not show again')}</button></footer>
  </section>;
}
