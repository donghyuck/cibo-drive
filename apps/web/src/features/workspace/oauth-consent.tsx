import {useEffect, useState} from 'react';
import {api} from '../../shared/api/drive-api';
import {ArrowRight, BookOpen, Check, FileDown, FilePenLine, FolderPlus, ShieldCheck, Trash2} from 'lucide-react';
import {useDriveLocale, UiMessage} from '../../shared/i18n/drive-language';
import {Button} from '../../shared/ui/ui-controls';

const clients: Record<string,string> = {
  'cibo-chatgpt':'ChatGPT', 'cibo-knowledge':'Cibo Knowledge',
  'cibo-claude':'Claude', 'cibo-gemini':'Gemini CLI', 'cibo-codex':'Codex',
};
type Choice = 'approveWrite' | 'approveEdit' | 'approveTrash' | 'approveOriginals';
type Decision = Record<Choice, boolean> & {serviceScopes:string[];approve:boolean; approvePersonalMail:boolean; approveNaverMail:boolean; readOnlyTeam:boolean; webCatalog:boolean};
type Props = {
  request: Record<string,string>;
  email: string;
  team?: string;
  active: boolean;
  viewer: boolean;
  busy: boolean;
  error: string;
  decide: (choice:Decision)=>void;
};

type Mail = {provider:'bizbee'|'naver';address:string;mcpEnabled:boolean;sendEnabled:boolean;attachmentEnabled:boolean};
type PersonalAccess = {mail:Mail[]; gitlab:boolean; sending: Record<string,boolean>};

function usePersonalAccess(team:boolean, legacy:boolean, companyMail:boolean, active:boolean, mailRequested:boolean, gitRequested:boolean) {
  const [access,setAccess]=useState<PersonalAccess>();
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    if(legacy || !active) return;
    if(!mailRequested&&!gitRequested){
      setAccess({mail:[],gitlab:false,sending:{}});
      return;
    }
    const controller=new AbortController();
    const opts={signal:controller.signal};
    setFailed(false);
    const withMail=mailRequested&&(team||companyMail);
    Promise.all([
      withMail?api('personal-mail',opts):{connections:[]},
      withMail?api('personal-mail/sending',opts):{},
      gitRequested?api('gitlab',opts):{projects:[]},
    ]).then(([catalog,sending,git])=>{
      if(controller.signal.aborted)return;
      setAccess({
        mail:catalog.connections.filter((c:Mail)=>c.mcpEnabled),
        gitlab:git.projects.some((p:{reviewEnabled:boolean})=>p.reviewEnabled),sending,
      });
    }).catch(()=>{if(!controller.signal.aborted)setFailed(true)});
    return ()=>controller.abort();
  },[team,legacy,companyMail,active,attempt,mailRequested,gitRequested]);
  return {access,failed,reload:()=>retry(n=>n+1)};
}

export function OAuthConsent({request,email,team,active,viewer,busy,error,decide}:Props) {
  const {t,label}=useDriveLocale();
  const [choices,setChoices]=useState<Record<Choice,boolean>>({
    approveWrite:false,approveEdit:false,approveTrash:false,approveOriginals:false,
  });
  const app=Object.hasOwn(clients,request.client_id) ? clients[request.client_id] : t('ui.mcp-app');
  const legacy=request.client_id==='cibo-knowledge';
  const scope=new Set(request.scope?.split(' '));
  const customWeb=request.client_id==='cibo-chatgpt' && request.redirect_uri==='https://chatgpt.com/connector_platform_oauth_redirect';
  const [services,setServices]=useState<string[]>([]);
  const companyMail=['cibo-chatgpt','cibo-codex'].includes(request.client_id);
  const serviceOptions=[
    ['mail:read',!team?label('허용한 비즈비·네이버 메일 읽기','Read enabled Bizbee and NAVER mail'):label('메일 및 허용된 첨부 읽기','Read mail and permitted attachments'),''],
    ['mail:draft',label('메일 초안 작성 및 웹 승인 요청','Prepare drafts for web approval'),'mail:read'],
    ['mail:send',label('채팅 승인 후 메일 발송','Send mail after chat approval'),'mail:draft'],
    ['repository:read',team?label('GitLab 및 SVN 조회 (SVN은 저장소 읽기도 필요)','Read GitLab and SVN (SVN also needs storage access)'):label('개인 GitLab 조회','Read personal GitLab projects'),''],
    ['repository:write',label('SVN 커밋 승인 요청 (저장소 읽기 필요)','Request SVN commit approval (requires storage access)'),'repository:read'],
    ['storage:read',label('허용된 개인 저장소 자료 조회','Read authorized personal storage'),''],
    ['storage:write',!team?label('Google Drive·MYBOX에 새 파일 저장','Save new files to Google Drive and MYBOX'):label('허용된 MYBOX 폴더에 파일 생성','Create files in permitted MYBOX folders'),'storage:read'],
  ].filter(([key])=>scope.has(key) && (team || (request.client_id==='cibo-chatgpt' && (key==='storage:read'||key==='storage:write')) || key==='repository:read' || (companyMail && key.startsWith('mail:'))));
  function toggleService(key:string,on:boolean){
    const next=new Set(services);
    if(on)next.add(key);else next.delete(key);
    if(!next.has('storage:read'))next.delete('repository:write');
    for(const [id,,parent] of serviceOptions)if(parent&&!next.has(parent))next.delete(id);
    setServices([...next]);
  }
  const {access,failed,reload}=usePersonalAccess(!!team,legacy,companyMail,active,scope.has('mail:read'),scope.has('repository:read'));
  const minimal=app==='ChatGPT' && !serviceOptions.length && !scope.has('documents:write');
  const loading=active&&!legacy&&!access;
  const readOnlyTeam=companyMail && (!team || viewer) && scope.has('documents:write');
  const write=!readOnlyTeam && scope.has('documents:write');
  const required=[
    {key:'approveWrite',scope:'documents:write',icon:FolderPlus,title:label('폴더 생성과 파일 업로드','Create folders and upload files'),help:label('허용된 작업 폴더에 새 자료를 추가합니다.','Add new items in approved work folders.')},
    {key:'approveEdit',scope:'documents:edit',icon:FilePenLine,title:label('기존 파일과 폴더 편집','Edit existing files and folders'),help:label('이름과 위치를 변경하거나 파일 내용을 교체합니다.','Rename or move items and replace file contents.')},
    {key:'approveTrash',scope:'documents:trash',icon:Trash2,title:label('휴지통 이동과 복원','Move to trash and restore'),help:label('파일과 폴더를 휴지통에 보내거나 복원합니다.','Move files and folders to trash or restore them.')},
  ] as const;
  const requested=readOnlyTeam?[]:required.filter(item=>scope.has(item.scope));
  const remaining=requested.filter(item=>!choices[item.key]).length;
  const reason=!active ? t('ui.account-suspended')
    : !team && (legacy || requested.length) ? label('이 요청에는 팀 공간이 필요합니다. 개인 GitLab만 사용하려면 읽기 전용으로 연결하세요.','This request requires a team workspace. Use read-only access for personal GitLab.')
    : viewer && requested.length ? label('조회자는 쓰기 권한을 승인할 수 없습니다. 읽기 전용으로 다시 연결하세요.','Viewers cannot approve write access. Reconnect with read-only access.') : '';
  const optional=!!team&&!legacy&&(app!=='ChatGPT'||write);
  const hint=reason || (remaining ? label('필수 권한 '+remaining+'개를 선택하면 승인할 수 있습니다.', 'Select '+remaining+' remaining required permission'+(remaining===1?'':'s')+' to continue.') : '');
  // Only requested permissions count. Original downloads require separate consent.
  const total = requested.length + serviceOptions.length;
  const selected = requested.length - remaining + services.length;
  function toggleAll(on:boolean) {
    setChoices(previous=>{
      const next={...previous};
      for(const item of requested)next[item.key]=on;
      return next;
    });
    setServices(on ? serviceOptions.map(([key])=>key) : []);
  }
  const respond=(approve:boolean)=>decide({
    approve,approveNaverMail:approve&&!team&&companyMail&&services.includes('mail:read'),webCatalog:customWeb,serviceScopes:approve?services:[],approvePersonalMail:approve && companyMail && services.includes('mail:read'),readOnlyTeam,approveOriginals:approve && optional && choices.approveOriginals,
    approveWrite:approve && write && choices.approveWrite,
    approveEdit:approve && scope.has('documents:edit') && choices.approveEdit,
    approveTrash:approve && scope.has('documents:trash') && choices.approveTrash,
  });
  const options: {key:Choice; icon:typeof FileDown; title:string; help:string}[]=[...requested];
  if(optional) options.push({key:'approveOriginals',icon:FileDown,title:label('원본 파일 다운로드','Download original files'),help:label('모든 형식의 팀 문서 원본을 받을 수 있습니다. 본문 검색에는 필요하지 않습니다.','Allow original team files in all formats. Not needed for text search.')});
  return <section className="oauth-card" aria-labelledby="consent-title">
    <div className="oauth-brand"><img src="/icon.png" width="46" height="46" alt="Cibo Drive"/><ArrowRight size={18} aria-hidden/><strong>{app}</strong></div>
    <h1 id="consent-title">{label(app+' 연결을 승인할까요?', 'Connect to '+app+'?')}</h1>
    <p className="oauth-account">{email}<br/><strong>{team || label('개인 계정','Personal account')}</strong></p>
    {app==='ChatGPT' && <p className="oauth-alias">{label('ChatGPT에서 입력한 별칭은 연결을 구분하는 이름입니다. 위 로그인 계정의 권한으로 연결됩니다.', 'A ChatGPT nickname labels this connection. Access comes from the account shown above.')}</p>}
    {readOnlyTeam && team && <p className="oauth-reduced">{label('조회자 계정으로 연결합니다. 팀 파일 생성·수정·삭제는 허용되지 않습니다.','Connecting as a viewer. Team files cannot be created, edited or deleted.')}</p>}
    {minimal&&<p className="oauth-reduced">{team?label('지금은 팀 문서 검색과 본문 읽기만 허용합니다.','Start with team document search and reading only.'):label('서비스 연결과 권한 설정을 시작할 수 있습니다.','Start connecting personal services and managing permissions.')} {label('메일, 개인 저장소, 버전 관리는 사용할 때 따로 요청합니다.','Mail, storage and repository access are requested when needed.')}</p>}
    <div className="oauth-permissions">
      {team && <div><BookOpen size={19} aria-hidden/><span><strong>{label('팀 문서 검색과 본문 읽기','Search and read team documents')}</strong>
        <small>{legacy?t('ui.cibo-knowledge-only-uses-filename-search'):label('이 팀에서 볼 수 있는 문서와 에이전트 사용을 허용한 자료만 이용합니다.','Only documents you can view and sources enabled for agent access are available.')}</small></span>
        <span className="oauth-state"><Check size={14} aria-hidden/>{label('기본','Included')}</span>
      </div>}
      {loading && !failed && <p role="status">{label('연결 권한 확인 중…','Checking connections…')}</p>}
      {failed && <p role="alert">{label('연결 권한을 확인하지 못했습니다.','Could not check your connections.')} <button type="button" onClick={reload}>{label('다시 확인','Retry')}</button></p>}
      {scope.has('repository:read')&&access?.gitlab && <div><BookOpen size={19} aria-hidden/><span><strong>{label('GitLab 프로젝트 조회','Read GitLab projects')}</strong>
        <small>{label('에이전트 접근을 허용한 프로젝트만 조회합니다.','Only projects enabled for agents.')}</small></span></div>}
      {scope.has('mail:read')&&access?.mail.map(mail=>{
        const send=scope.has('mail:draft')&&mail.sendEnabled&&access.sending[mail.provider];
        return <div key={mail.provider+mail.address}><ShieldCheck size={19} aria-hidden/><span>
          <strong>{mail.provider==='bizbee'?label('내 회사 메일','My company email'):label('네이버 메일','NAVER Mail')}</strong>
          <small>{mail.address}</small>
          <small>{send ? label('메일 검색, 본문 읽기, 초안 작성이 가능합니다. 발송 전 수신자와 내용을 확인하고 매번 승인해야 합니다.', 'Search, read and draft mail. Review the recipients and content and approve each send.') : label('메일 검색과 본문 읽기만 가능합니다. 초안 작성과 발송은 꺼져 있습니다.', 'Search and read only. Drafting and sending are unavailable.')}</small>
          {send && scope.has('mail:send') && <small>{label('새 연결은 웹에서 발송을 승인합니다. 채팅에서 승인하려면 연결 후 메일 설정에서 이 연결을 선택하세요.', 'New connections require web approval. To approve in chat, select this connection in mail settings after connecting.')}</small>}
          {mail.attachmentEnabled && <small>{label('첨부파일 읽기 허용','Attachment reading enabled')}</small>}
        </span><span className="oauth-state">{send?label('승인 후 발송','Approval required'):label('읽기','Read')}</span></div>
      })}
      {!minimal&&access&&!team&&!scope.has('storage:read')&&!access.gitlab&&!access.mail.length&&<p>{label('현재 사용을 허용한 개인 서비스가 없습니다. 연결 후 플러그인 → 내 연결에서 허용할 수 있습니다.','No personal services enabled yet. Enable them in Plugins → My connections.')}</p>}
      {!minimal&&access&&<p className="oauth-scope-note">{label('내 연결에서 허용한 서비스만 사용합니다. 나중에 허용하거나 해제한 내용도 반영됩니다.','Only enabled connections are used. Changes in My connections apply after approval too.')}</p>}
      {app==='ChatGPT' && total>1 && <label className="oauth-select-all">
        <ShieldCheck size={19} aria-hidden/>
        <span><strong>{label('요청 권한 모두 선택','Select all requested permissions')}</strong>
          <small>{label('아래 권한을 확인한 뒤 연결 승인을 누르세요.','Review the permissions below before approving the connection.')}{optional && label(' 원본 다운로드는 따로 선택하세요.',' Choose original downloads separately.')}</small>
        </span>
        <span className="oauth-state">{selected} / {total}
          <input type="checkbox" aria-label={label('요청 권한 모두 선택','Select all requested permissions')}
            ref={el=>{if(el)el.indeterminate=selected>0 && selected<total}}
            checked={selected===total} disabled={busy || loading || failed || !!reason}
            onChange={e=>toggleAll(e.target.checked)}/>
        </span>
      </label>}
      {options.map(({key,title,help,icon:Icon})=><label key={key}>
        <Icon size={19} aria-hidden/><span><strong>{title}</strong><small>{help}</small></span>
        <span className="oauth-state">{key==='approveOriginals'?label('선택','Optional'):label('필수','Required')}
          <input type="checkbox" checked={choices[key]} disabled={busy||!!reason} onChange={e=>setChoices({...choices,[key]:e.target.checked})}/>
        </span>
      </label>)}
      {serviceOptions.length>0 && <p className="oauth-step-note">{label('요청한 작업에 필요한 항목만 선택하세요. 승인해도 메일 발송이나 파일 변경이 바로 실행되지 않습니다.','Select only what this task needs. Granting access will not send mail or change files.')}</p>}
      {serviceOptions.map(([key,title,parent])=><label key={key}>
        <ShieldCheck size={19} aria-hidden/><span><strong>{title}</strong>
          {!team && key==='storage:write' && <small>{label(
            'Google Drive 전용 폴더에는 TXT와 첨부파일을, 허용된 MYBOX 폴더에는 첨부파일을 저장합니다. 첨부파일은 개당 최대 8 MiB이며 기존 파일을 덮어쓰지 않습니다.',
            'Save TXT files and attachments in the dedicated Google Drive folder, or attachments in permitted MYBOX folders. Each attachment can be up to 8 MiB. Existing files are never overwritten.',
          )}</small>}
          <small>{key}</small></span>
        <span className="oauth-state">{label('선택','Optional')}
          <input type="checkbox" value={key} checked={services.includes(key)}
            disabled={busy||!!reason||!!parent&&!services.includes(parent)||key==='repository:write'&&!services.includes('storage:read')}
            onChange={e=>toggleService(key,e.target.checked)}/>
        </span>
      </label>)}
    </div>
    <details><summary><ShieldCheck size={16} aria-hidden/>{label('연결 정보와 해제 방법','Connection details and revocation')}</summary>
      <p>{label('승인 후 돌아갈 주소','Return address')}<br/><code>{request.redirect_uri}</code></p>
      <p>{label('설정 → AI Agent 연결 → 내 연결에서 언제든 해제할 수 있습니다.','Revoke anytime in Settings → AI Agent connections → My connections.')}</p>
    </details>
    {error && <p role="alert"><UiMessage text={error}/></p>}
    <p id="consent-hint" aria-live="polite">{hint}</p>
    <div className="oauth-actions">
      <Button disabled={busy} onClick={()=>respond(false)}>{t('ui.deny')}</Button>
      <Button className="primary" aria-describedby="consent-hint" disabled={busy || loading || !!hint} onClick={()=>respond(true)}>
        {busy?t('ui.processing-2'):label('연결 승인','Approve connection')}
      </Button>
    </div>
  </section>
}
