import {useState} from 'react';
import {ArrowRight, BookOpen, Check, FileDown, FilePenLine, FolderPlus, ShieldCheck, Trash2} from 'lucide-react';
import {useDriveLocale, UiMessage} from './drive-language';
import {Button} from './ui-controls';

const clients: Record<string,string> = {
  'cibo-chatgpt':'ChatGPT', 'cibo-knowledge':'Cibo Knowledge',
  'cibo-claude':'Claude', 'cibo-gemini':'Gemini CLI', 'cibo-codex':'Codex',
};
type Choice = 'approveWrite' | 'approveEdit' | 'approveTrash' | 'approveOriginals';
type Decision = Record<Choice, boolean> & {approve:boolean; approvePersonalMail:boolean; readOnlyTeam:boolean};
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

export function OAuthConsent({request,email,team,active,viewer,busy,error,decide}:Props) {
  const {t,label}=useDriveLocale();
  const [choices,setChoices]=useState<Record<Choice,boolean>>({
    approveWrite:false,approveEdit:false,approveTrash:false,approveOriginals:false,
  });
  const app=Object.hasOwn(clients,request.client_id) ? clients[request.client_id] : t('ui.mcp-app');
  const legacy=request.client_id==='cibo-knowledge';
  const scope=new Set(request.scope?.split(' '));
  const companyMail=['cibo-chatgpt','cibo-codex'].includes(request.client_id);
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
  const optional=!!team&&!legacy;
  const hint=reason || (remaining ? label('필수 권한 '+remaining+'개를 선택하면 승인할 수 있습니다.', 'Select '+remaining+' remaining required permission'+(remaining===1?'':'s')+' to continue.') : '');
  const respond=(approve:boolean)=>decide({
    approve,approvePersonalMail:approve && companyMail,readOnlyTeam,approveOriginals:approve && optional && choices.approveOriginals,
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
    {readOnlyTeam && <p className="oauth-reduced">{team
      ? label('조회자 계정으로 연결합니다. 팀 파일 생성·수정·삭제는 허용되지 않습니다.','Connecting as a viewer. Team files cannot be created, edited or deleted.')
      : label('개인 연결만 사용합니다. 팀 저장소 권한은 부여되지 않습니다.','Only your personal connections are available. No team storage access is granted.')}</p>}
    <div className="oauth-permissions">
      <div><BookOpen size={19} aria-hidden/><span><strong>{team?label('팀 문서 검색과 본문 읽기','Search and read team documents'):label('개인 GitLab 프로젝트 조회','Read personal GitLab projects')}</strong>
        <small>{legacy?t('ui.cibo-knowledge-only-uses-filename-search'):team?label('내가 볼 수 있는 문서와 에이전트 사용을 허용한 연결에 접근합니다. 메일 발송은 별도 승인이 필요합니다.','Access documents you can view and connections enabled for agents. Sending email requires separate approval.'):label('에이전트 접근을 허용한 프로젝트만 조회합니다.','Only projects enabled for agents.')}</small></span>
        <span className="oauth-state"><Check size={14} aria-hidden/>{label('기본','Included')}</span>
      </div>
      {companyMail && <div><ShieldCheck size={19} aria-hidden/><span>
        <strong>{label('내 회사 메일','My company email')}</strong>
        <small>{label('내가 열람을 허용한 비즈비 계정만 사용합니다. 팀 권한과 별개이며, 발송은 허용 설정과 매번 승인이 필요합니다.', 'Only Bizbee accounts you enabled are available, independently of team access. Sending requires permission and your approval each time.')}</small>
      </span><span className="oauth-state">{label('개인','Personal')}</span></div>}
      {options.map(({key,title,help,icon:Icon})=><label key={key}>
        <Icon size={19} aria-hidden/><span><strong>{title}</strong><small>{help}</small></span>
        <span className="oauth-state">{key==='approveOriginals'?label('선택','Optional'):label('필수','Required')}
          <input type="checkbox" checked={choices[key]} disabled={busy||!!reason} onChange={e=>setChoices({...choices,[key]:e.target.checked})}/>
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
      <Button className="primary" aria-describedby="consent-hint" disabled={busy || !!hint} onClick={()=>respond(true)}>
        {busy?t('ui.processing-2'):write?t('ui.approve-read-and-write'):t('ui.approve-read-access')}
      </Button>
    </div>
  </section>
}
