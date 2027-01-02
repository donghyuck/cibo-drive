import {useEffect, useState} from 'react';
import {Cloud, Mail, GitBranch, Users, Copy, ChevronDown, RefreshCw, ShieldCheck} from 'lucide-react';
import {AssistantGuide, ConnectionPath} from './assistant-guide';
import {useDriveLocale} from '../../shared/i18n/drive-language';
import {Accordion} from '../../shared/ui/ui-controls';
import {api,post} from '../../shared/api/drive-api';
import {onboardingKey} from './first-use';
import type {PluginCategory} from './plugin-directory';
import type {Connection} from '../personal-drive/personal-drives';

type Source = 'storage'|'mail'|'version'|'team';
type Check = 'loading'|'error'|'empty'|'permission'|'ready';
const names = {google:'Google Drive',onedrive:'OneDrive',mybox:'MYBOX'};

function useCheck(path:string, revision:number) {
  const [value,setValue]=useState<{path:string;revision:number;state:Check}>();
  useEffect(()=>{
    if(!path)return;
    const controller=new AbortController();
    const report=(state:Check)=>{if(!controller.signal.aborted)setValue({path,revision,state})};
    // Only read the selected service's configuration. Never open files or messages.
    void api(path,{signal:controller.signal}).then(data=>{
      if(path==='mcp-tokens')return report(data.some((x:{oauth:boolean})=>x.oauth)?'ready':'empty');
      if(path==='personal-mail')return report(!data.connections.length?'empty':
        data.connections.some((x:{mcpEnabled:boolean})=>x.mcpEnabled)?'ready':'permission');
      report(!data.accounts.length?'empty':
        data.projects.some((x:{reviewEnabled:boolean})=>x.reviewEnabled)?'ready':'permission');
    }).catch(()=>report('error'));
    return ()=>controller.abort();
  },[path,revision]);
  return value?.path===path&&value.revision===revision?value.state:'loading';
}

export function HomeServices({accountId,eligible,team,teamDrives,connections,openDrive,openAgent,openPlugins}:{
  accountId:string;eligible:boolean;team:boolean;teamDrives:number;connections?:Connection[]|null;
  openDrive:(id:string)=>void;openAgent:()=>void;openPlugins:(category:PluginCategory,connected?:boolean)=>void;
}) {
  const {label:l}=useDriveLocale();
  const key=onboardingKey(accountId);
  const [expanded,setExpanded]=useState(()=>{
    try {
      const saved=sessionStorage.getItem(key);
      if(saved)return saved==='open';
    }catch{}
    return eligible||!teamDrives;
  });
  useEffect(()=>{
    if(!eligible)return;
    try{if(!sessionStorage.getItem(key))sessionStorage.setItem(key,'open')}catch{}
    void post('onboarding/seen',{}).catch(()=>{});
  },[eligible,key]);
  const [source,select]=useState<Source>(()=>{
    try {
      const prev=sessionStorage.getItem(key+':source');
      if(prev==='team'||prev==='storage'||prev==='version'||prev==='mail')return prev;
    }catch{}
    return teamDrives?'team':'storage';
  });
  const [revision,refresh]=useState(0);
  const [copied,notice]=useState('');
  const state=useCheck(!expanded?'':source==='mail'?'personal-mail':source==='version'?'gitlab':'',revision);
  const agent=useCheck(expanded?'mcp-tokens':'',revision);
  const options=[
    {id:'storage',icon:Cloud,title:l('개인 드라이브','Personal drive')},
    {id:'mail',icon:Mail,title:l('메일','Mail')},
    {id:'version',icon:GitBranch,title:'GitLab'},
    {id:'team',icon:Users,title:l('팀 문서','Team files')},
  ] as const;
  const usable=connections?.filter(c=>c.auth?.state!=='reauth_required');
  const current=usable?.find(c=>c.roots.length)??usable?.[0]??connections?.[0];
  const provider=current?names[current.provider]:'';
  const renewal=connections?.filter(c=>c.auth?.state==='reauth_required'||c.auth?.state==='expiring');
  const loading=l('연결 상태를 확인하고 있어요.','Checking connections…');
  const failed=l('상태를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.','Could not check the status. Please try again.');
  let hint='',action='',question='',run:()=>void=()=>{};
  if(source==='team'){
    hint=!team?l('팀 관리자가 가입 이메일로 초대하면 홈에서 수락하세요.','Ask your administrator to invite your sign-in email, then accept on Home.'):
      !teamDrives?l('팀에 참여했지만 볼 수 있는 드라이브가 없어요. 팀 관리자에게 읽기 권한을 요청하세요.','You joined the team. Ask your administrator for read access to a drive.'):
      l('볼 수 있는 팀 드라이브 '+teamDrives+'개가 있어요. 아래 저장소에서 확인하세요.',teamDrives+' team drive(s) available below.');
    question=l('내가 읽을 수 있는 팀 드라이브 이름만 알려 줘.','List only the team drives I can read.');
  }else if(source==='storage'){
    if(connections===undefined)hint=loading;
    else if(connections===null){hint=failed;action=l('다시 확인','Retry');run=()=>location.reload()}
    else if(!current){
      hint=l('Google Drive, OneDrive, MYBOX 중 하나를 연결하고 사용할 폴더를 고르세요.','Connect Google Drive, OneDrive or MYBOX, then choose a folder.');
      action=l('저장소 연결','Connect storage');run=()=>openPlugins('storage');
    }else{
      const renew=current.auth?.state==='reauth_required';
      hint=provider+' · '+(renew?l('같은 계정으로 다시 인증하세요.','Sign in again with the same account.'):
        !current.roots.length?l('계정을 연결했어요. 이제 사용할 폴더를 선택하세요.','Account connected. Choose a folder to continue.'):
        l('폴더 '+current.roots.length+'개를 선택했어요. AI에 허용할 범위를 확인하세요.',current.roots.length+' folder(s) selected. Check AI permissions.'));
      action=renew?l('인증 갱신','Renew access'):!current.roots.length?l('폴더 선택','Choose folder'):l('권한 확인','Review access');
      run=()=>openDrive(current.id);
    }
    question=l((provider||'개인 드라이브')+'의 연결 상태와 허용된 폴더만 알려 줘. 파일은 열지 마.', 'Check my '+(provider||'personal drive')+' connection and allowed folders. Do not open files.');
  }else{
    const mail=source==='mail';
    hint=state==='loading'?loading:state==='error'?failed:state==='empty'?
      (mail?l('비즈비 또는 네이버 메일을 연결하세요. 발송 권한은 필요 없어요.','Connect Bizbee or NAVER Mail. No sending access needed.'):l('GitLab을 연결하고 프로젝트를 고르세요.','Connect GitLab and choose a project.')):
      state==='permission'?(mail?l('내 연결에서 메일 열람을 허용하세요.','Enable reading in My connections.'):l('내 연결에서 프로젝트의 에이전트 조회를 허용하세요.','Enable agent access for a project in My connections.')):
      (mail?l('열람을 허용한 메일 계정이 있어요.','Mail reading is enabled.'):l('조회를 허용한 프로젝트가 있어요.','Project access is enabled.'));
    action=state==='empty'?l('서비스 연결','Connect service'):l('연결 관리','Manage connections');
    run=()=>openPlugins(source,state==='permission'||state==='ready');
    question=mail?l('연결한 메일에서 이번 주 답장이 필요한 요청을 정리해 줘. 발송하지 마.','List requests needing a reply this week. Do not send mail.'):l('연결한 GitLab 프로젝트의 열린 이슈를 담당자별로 정리해 줘.','Group open GitLab issues by assignee.');
  }
  const agentHint=agent==='loading'?loading:agent==='error'?failed:agent==='ready'?
    l('OAuth 연결이 있어요. 대화에서 같은 계정과 작업 권한을 확인하세요.','OAuth connection found. Check your account and permissions in chat.'):
    l('ChatGPT나 Claude에서 Cibo Drive를 연결하고 필요한 권한만 승인하세요.','Connect Cibo Drive in ChatGPT or Claude and approve only the access you need.');
  return <div className="home-services">
    <section className="start-panel">
      <button className="start-toggle" type="button" aria-expanded={expanded} onClick={()=>{
        try{sessionStorage.setItem(key,expanded?'minimized':'open')}catch{}
        setExpanded(!expanded);
      }}>{team?l('팀과 개인 자료로 시작하기','Get started with team and personal sources'):l('개인 공간에서 시작하기','Get started in your personal space')}<ChevronDown size={18}/></button>
      {expanded&&<>
        {team&&!teamDrives&&source!=='team'&&<p className="start-note">{l('팀에 참여했어요. 팀 자료가 필요하면 관리자에게 드라이브 읽기 권한을 요청하세요.','Team joined. Ask your administrator for drive read access if needed.')}</p>}
        <div className="start-tabs" role="group" aria-label={l('자료 선택','Choose a source')}>
          {options.map(({id,title,icon:Icon})=><button key={id} type="button" aria-pressed={source===id} onClick={()=>{select(id);notice('');try{sessionStorage.setItem(key+':source',id)}catch{}}}><Icon size={17}/>{title}</button>)}
        </div>
        {source==='storage'&&renewal?.map(c=><p className="start-note" key={c.id}>
          {names[c.provider]} · {c.auth?.state==='reauth_required'?l('인증 갱신 필요','Renewal required'):l('7일 이내 인증 만료 예정','Expires within 7 days')}
          <button type="button" onClick={()=>openDrive(c.id)}>{l('연결 설정','Connection settings')}</button></p>)}
        {source==='storage'&&!!connections?.length&&<div className="start-links"><button type="button" onClick={()=>openPlugins('storage')}>{l('다른 저장소 연결','Add another drive')}</button></div>}
        <ol className="start-steps">
          <li><div><strong>{l('자료 연결','Connect a source')}</strong><p aria-live="polite">{hint}</p></div>
            {action&&<button type="button" onClick={run}>{action}</button>}</li>
          <li><div><strong>{l('AI 연결','Connect AI')}</strong><p>{agentHint}</p></div>
            <button type="button" onClick={openAgent}>{l('연결 방법 보기','How to connect')}</button></li>
          <li><div><strong>{l('첫 질문','First question')}</strong><p className="start-question">{question}</p></div>
            <button type="button" onClick={async()=>{try{await navigator.clipboard.writeText(question);notice(l('복사 완료','Copied'))}catch{notice(l('직접 복사해 주세요','Select text to copy'))}}}><Copy size={15}/><span aria-live="polite">{copied||l('질문 복사','Copy question')}</span></button></li>
        </ol>
        <div className="start-links"><button type="button" onClick={()=>{refresh(n=>n+1);notice('');if(source==='storage'||source==='team')location.reload()}}><RefreshCw size={14}/>{l('상태 다시 확인','Check again')}</button>
        <button type="button" onClick={()=>openPlugins('all')}>{l('전체 서비스','All services')}</button>
        <a href="/guide#try" target="_blank" rel="noopener noreferrer">{l('질문 예시','Examples')}</a>
        <a href="/support" target="_blank" rel="noopener noreferrer">{l('도움 요청','Get help')}</a></div>
      </>}
    </section>
    <Accordion className="home-access" title={<span><ShieldCheck size={20} aria-hidden/>{l('내 자료를 어디까지 읽을 수 있나요?','Which files can my assistant read?')}</span>}>
      {team&&<ConnectionPath/>}
      <AssistantGuide team={team} openPlugins={openPlugins}/>
    </Accordion>
  </div>;
}
