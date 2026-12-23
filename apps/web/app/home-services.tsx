import {Cloud, Mail, GitBranch, MessagesSquare, ArrowRight} from 'lucide-react';
import {useDriveLocale} from './drive-language';
import {Accordion, Link} from './ui-controls';
import type {PluginCategory} from './plugin-directory';

export function HomeServices({team,openAgent,openPlugins,empty}:{
  team:boolean; empty:boolean; openAgent:()=>void; openPlugins:(category:PluginCategory)=>void;
}) {
  const {label}=useDriveLocale();
  const services = [
    {category:'storage', icon:Cloud, name:label('개인 드라이브','Personal drive'), text:'Google Drive · OneDrive · MYBOX'},
    {category:'mail', icon:Mail, name:label('메일','Mail'), text:label('비즈비 · 네이버 메일','Bizbee · NAVER Mail')},
    {category:'version', icon:GitBranch, name:label('버전 관리','Version control'), text:'GitLab · SVN'},
  ] as const;
  return <div className="home-services">
    {!team && <>
      <h2>{empty?label('어떤 서비스를 먼저 연결할까요?','What would you like to connect first?'):label('업무 서비스','Work services')}</h2>
      <div className="home-providers">{services.map(({category,icon:Icon,name,text})=>
        <button type="button" key={category} onClick={()=>openPlugins(category)}>
          <Icon size={22} aria-hidden/><strong>{name}</strong><small>{text}</small>
          <span>{label('플러그인 보기','View plugins')} <ArrowRight size={15}/></span>
        </button>)}</div>
    </>}
    <div className="home-assistant">
      <MessagesSquare aria-hidden/>
      <div><strong>{label('어시스턴트로 질문하기','Ask an assistant')}</strong>
        <p>{team ? label('“두 기획서의 일정을 근거와 원문 링크와 함께 비교해 줘.”','“Compare the schedules in both proposals and cite the original files.”')
          :label('GitLab에서 에이전트 조회를 허용한 프로젝트의 변경 이력을 ChatGPT나 Claude에 물어보세요.','Ask ChatGPT or Claude about changes in GitLab projects enabled for agent access.')}</p>
      </div>
      <button type="button" onClick={openAgent}>{label('연결 방법 보기','How to connect')}</button>
    </div>
    <Accordion title={label('사용 안내','How to get started')}>
      <p>{team?label('팀 드라이브에서 문서를 연 후 어시스턴트 연결을 승인하고 문서 내용에 관해 질문하세요.','Open a team document, authorize your assistant and ask about its contents.'):
        label('플러그인에서 개인 드라이브에 로그인하고 사용할 폴더를 선택하세요. GitLab은 서버 주소와 읽기 전용 토큰을 등록한 다음 프로젝트를 선택하세요. 팀 문서가 필요하면 관리자에게 권한을 요청하세요.','Sign in to your personal drive in Plugins and choose a folder. For GitLab, enter the server URL and a read-only token, then choose a project. Ask your administrator for team access.')}</p>
      <Link href="/about" target="_blank" rel="noopener noreferrer">{label('서비스 소개','About Cibo Drive')}</Link>
    </Accordion>
  </div>;
}
