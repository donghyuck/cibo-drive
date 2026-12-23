'use client';

import {useState} from 'react';
import {ArrowRight, Cloud, FolderOpen, GitBranch, MessagesSquare, ShieldCheck} from 'lucide-react';
import {useDriveLocale} from './drive-language';
import type {PluginCategory} from './plugin-directory';

type GuideProps = {
  team?: boolean;
  openPlugins?: (category: PluginCategory) => void;
};

export function AssistantGuide({team,openPlugins}:GuideProps) {
  const {label}=useDriveLocale();
  const [source,select]=useState(team===false?'gitlab':'team');
  const choices=[
    {id:'team',name:label('팀 드라이브','Team drive'),icon:FolderOpen},
    {id:'personal',name:label('개인 저장소','Personal storage'),icon:Cloud},
    {id:'gitlab',name:'GitLab',icon:GitBranch},
  ];
  const question=source==='team'
    ? label('지난 회의에서 정한 발표 날짜를 찾아줘. 날짜가 나온 문장과 원문 링크도 보여줘.','When did we agree to present? Show the sentence from the meeting notes and link to the source.')
    : source==='personal'
      ? label('MYBOX에서 내가 연결한 폴더에 있는 파일 이름을 보여줘.','List the files in my connected MYBOX folder.')
      : label('내가 연결한 GitLab 프로젝트를 보여줘.','Show me the GitLab projects I connected.');
  return <div className="assistant-guide">
    <div className="guide-sources segmented-control" role="group" aria-label={label('자료 위치','Source')}>
      {choices.map(({id,name,icon:Icon})=><button key={id} type="button" aria-pressed={source===id} onClick={()=>select(id)}>
        <Icon size={16} aria-hidden/>{name}
      </button>)}
    </div>
    <div className="guide-content" aria-live="polite">
      {source==='team' && <>
        {team===false && <p className="guide-note">{label('지금은 개인 공간을 사용 중이에요. 팀 자료가 필요하면 관리자에게 팀 이름과 필요한 폴더를 알려 주세요.','You have a personal workspace. Ask your administrator for access to the team and folder you need.')}</p>}
        {team!==false && <ol>
          <li>{label('드라이브에서 원하는 팀 폴더가 보이는지 확인하세요. 자료가 이미 있다면 다시 올릴 필요가 없어요.','Check that you can see the team folder in Drive. Files already there need no extra upload.')}</li>
          <li>{label('내가 볼 수 있는 문서도 폴더 설정에 따라 어시스턴트가 읽지 못할 수 있어요. 자료가 안 나오면 관리자에게 그 폴더의 ‘AI 작업 권한’을 확인해 달라고 하세요.','Your assistant can read documents allowed by both your access and the folder’s AI permissions.')}</li>
          <li>{label('연결한 뒤에는 파일 이름 대신 기억나는 내용으로 질문하세요. 답변의 원문 링크로 내용을 확인할 수 있어요.','Once connected, describe what you remember instead of typing the filename. Follow the source link to check the answer.')}</li>
        </ol>}
      </>}
      {source==='personal' && <>
        <p>{label('플러그인에서 Google Drive, OneDrive 또는 MYBOX를 연결하세요. 폴더를 고르면 개인 드라이브에서 파일을 볼 수 있어요.','Connect Google Drive, OneDrive or MYBOX in Plugins. Choose a folder to see its files in Personal drives.')}</p>
        {team===false ? <p>{label('현재 계정에서는 이 파일들을 웹에서만 볼 수 있어요. 어시스턴트로 파일을 찾으려면 관리자에게 팀 공간 권한을 요청하세요.','Your account can browse these files on the web. Ask your administrator about team access to use them with an assistant.')}</p> : <>
          <p><strong>Google Drive · OneDrive</strong></p>
          <p>{label('폴더를 연결해도 어시스턴트가 그 안의 문서를 바로 검색할 수는 없어요. 팀과 공유할 파일만 내려받아 팀 드라이브에 올리세요. 같은 폴더를 보는 팀원도 이 파일을 볼 수 있어요.','Your assistant cannot search these folders directly. Download only files you can share and upload them to a team folder. Anyone with access to that folder can see the copies.')}</p>
          <p><strong>NAVER MYBOX</strong></p>
          <p>{label('팀 공간에서 플러그인 → 내 연결 → MYBOX 설정을 여세요. ‘에이전트 조회’를 켜면 파일 이름을 찾을 수 있어요. 내용까지 읽으려면 ‘MYBOX 원본 읽기’도 켜세요.','In your team workspace, open Plugins → My connections → MYBOX settings. Enable Agent access to find filenames and Read MYBOX originals to read the files.')}</p>
        </>}
      </>}
      {source==='gitlab' && <ol>
        <li>{label('플러그인에서 GitLab을 선택하고 서버 주소를 입력하세요.','Choose GitLab in Plugins and enter your server address.')}</li>
        <li>{label('GitLab에서 읽기 전용 토큰(read_api)을 만들어 연결 창에만 붙여 넣으세요. 토큰은 비밀번호처럼 보관하세요.','Create a read-only GitLab token (read_api). Paste it only into the connection form and keep it private.')}</li>
        <li>{label('내 연결에서 프로젝트를 찾고 ‘프로젝트 연결’을 누르세요. 어시스턴트에 보여줄 프로젝트만 ‘에이전트 조회’를 켜세요.','Find the project in My connections and select Connect project. Enable Agent access only for projects you want the assistant to read.')}</li>
      </ol>}
      {openPlugins && source!=='team' && <button type="button" className="guide-shortcut" onClick={()=>openPlugins(source==='gitlab'?'version':'storage')}>
        {source==='gitlab'?label('GitLab 연결하러 가기','Go to GitLab plugins'):label('개인 저장소 연결하기','Connect personal storage')} <ArrowRight size={16}/>
      </button>}
      {(team!==false || source==='gitlab') && <div className="guide-example"><MessagesSquare size={19} aria-hidden/><div>
        <strong>{label('연결 후 이렇게 물어보세요','Try asking after you connect')}</strong><p>{question}</p>
      </div></div>}
    </div>
  </div>;
}

export function ConnectionPath(){
  const {label}=useDriveLocale();
  return <ol className="connection-path">
    <li><FolderOpen/>{label('자료 고르기','Choose files')}</li>
    <li><ShieldCheck/>{label('읽기 허용하기','Allow reading')}</li>
    <li><MessagesSquare/>{label('질문하기','Ask a question')}</li>
  </ol>;
}
