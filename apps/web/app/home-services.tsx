import {AssistantGuide, ConnectionPath} from './assistant-guide';
import {Cloud, Mail, ShieldCheck, GitBranch, MessagesSquare, ArrowRight} from 'lucide-react';
import {useDriveLocale} from './drive-language';
import {Accordion} from './ui-controls';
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
      <div><strong>{label('ChatGPT나 Claude에서 내 자료를 찾으려면?','How can I find my files with ChatGPT or Claude?')}</strong>
        <p>{team ? label('같은 라벨을 붙인 팀 문서와 개인 자료, 프로젝트 변경 내역을 한 번에 물어보세요.','Ask about team files, personal folders and project changes with one shared label.')
          :label('개인 공간에서는 GitLab 프로젝트를 연결하고 질문할 수 있어요. 아래에서 서비스별 사용 방법을 확인하세요.','In your personal workspace you can ask about connected GitLab projects. See how each service works below.')}</p>
      </div>
      <button type="button" onClick={openAgent}>{label('연결 방법 보기','How to connect')}</button>
    </div>
    <Accordion className="home-access" title={<span>
      <ShieldCheck size={20} aria-hidden/>
      {label('내 자료를 어디까지 읽을 수 있나요?','Which files can my assistant read?')}
    </span>}>
      {team&&<ConnectionPath/>}
      <AssistantGuide team={team} openPlugins={openPlugins}/>
    </Accordion>
  </div>;
}
