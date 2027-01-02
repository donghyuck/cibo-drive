'use client';

import {useState} from 'react';
import {ArrowRight, Cloud, FolderOpen, GitBranch, Mail, MessagesSquare, ShieldCheck} from 'lucide-react';
import {useDriveLocale} from '../../shared/i18n/drive-language';
import type {PluginCategory} from './plugin-directory';

type GuideProps = {
  team?: boolean;
  openPlugins?: (category:PluginCategory)=>void;
};

export function AssistantGuide({team,openPlugins}:GuideProps) {
  const {label:t}=useDriveLocale();
  const [source,select]=useState<'team'|'personal'|'version'|'mail'>(team===false?'personal':'team');
  const choices=[
    {id:'team',name:t('팀 드라이브','Team drive'),icon:FolderOpen},
    {id:'personal',name:t('개인 저장소','Personal storage'),icon:Cloud},
    {id:'version',name:t('버전 관리','Version control'),icon:GitBranch},
    {id:'mail',name:t('메일','Mail'),icon:Mail},
  ] as const;
  const question={
    team:t('회의록과 일정표에서 다음 발표 날짜가 같은지 확인하고, 근거 문장과 원문 링크를 보여줘.','Compare the presentation date in the meeting notes and the schedule. Quote the source lines and link to both documents.'),
    personal:team===false?t('Google Drive에서 지난달 회의록을 찾아서 다음에 할 일을 정리해 줘.','Find last month’s meeting notes on Google Drive and list the next steps.'):t('MYBOX의 행사 폴더에서 이름에 ‘신청서’가 들어간 파일을 찾아줘.','Find files with “registration” in their names in my Events folder on MYBOX.'),
    version:team===false?t('연결한 GitLab 프로젝트의 미해결 이슈를 담당자별로 정리해 줘.','Group open issues in my connected GitLab project by assignee.'):t('Google Drive와 SVN의 변경 사항을 비교해서 받을 파일과 보낼 파일을 나눠 줘. 충돌하는 파일도 알려줘.','Compare Google Drive with SVN. List incoming and outgoing files and flag conflicts.'),
    mail:t('지난주에 받은 견적 요청 메일을 찾아서 납기일을 확인하는 답장 초안을 써 줘.','Find last week’s quote request and draft a reply asking about the delivery date.'),
  };
  const category:PluginCategory=source==='personal'?'storage':source==='mail'?'mail':'version';
  return <div className="assistant-guide">
    <div className="guide-sources segmented-control" role="group" aria-label={t('자료 위치','Source')}>
      {choices.map(({id,name,icon:Icon})=><button key={id} type="button" aria-pressed={source===id} onClick={()=>select(id)}>
        <Icon size={16} aria-hidden/>{name}
      </button>)}
    </div>
    <div className="guide-content" aria-live="polite">
      {source==='team' && <>
        <h3>{t('회의록과 일정표의 날짜 비교하기','Check the meeting notes against the schedule')}</h3>
        {team===false&&<p>{t('먼저 관리자에게 필요한 팀 드라이브의 읽기 권한을 요청하세요.','Ask your administrator for read access to the team drive first.')}</p>}
        <ol>
          <li>{t('회의록과 일정표가 팀 드라이브에 있으면 그대로 사용하세요. 파일 이름을 몰라도 돼요.','Use the meeting notes and schedule already in the team drive. You don’t need their filenames.')}</li>
          <li>{t('ChatGPT나 Claude에서 Cibo Drive를 연결하고 두 문서를 비교해 달라고 하세요.','Connect Cibo Drive in ChatGPT or Claude and ask it to compare the documents.')}</li>
          <li>{t('답변에 나온 원문 링크를 열어 날짜를 확인하세요. 자료가 빠졌다면 관리자에게 폴더의 ‘AI 작업 권한’을 확인해 달라고 하세요.','Open the source links to check the dates. If a document is missing, ask the administrator to check its folder’s AI permissions.')}</li>
        </ol>
      </>}
      {source==='personal' && <>
        <h3>{t('개인 폴더에서 필요한 파일 찾기','Find files in a personal folder')}</h3>
        <p>{t('플러그인에서 저장소에 로그인하고 사용할 폴더를 고르세요. 개인 드라이브에서 파일을 확인할 수 있어요.','Sign in to your storage service in Plugins and pick a folder to browse in Personal drives.')}</p>
        <p><strong>Google Drive · OneDrive</strong></p>
        <p>{t('어시스턴트의 연결 설정에서 해당 저장소를 직접 연결하면 허용한 파일을 검색할 수 있어요. 사용하는 앱에서 해당 연결을 지원하는지 확인하세요.','If your assistant supports a connector for your storage provider, connect it in the assistant’s settings to search authorized files.')}</p>
        <p><strong>NAVER MYBOX</strong></p>
        <p>{team===false?t('Cibo Drive로 MYBOX를 검색하려면 팀 공간이 필요해요. 지금은 웹에서 폴더를 열어 보세요.','Searching MYBOX through Cibo Drive requires a team workspace. You can browse the folder on the web.'):t('플러그인 → 내 연결 → MYBOX 설정에서 폴더를 고르세요. ‘에이전트 조회’를 켜면 파일 이름을 찾고, ‘MYBOX 원본 읽기’까지 켜면 지원하는 파일 내용도 읽을 수 있어요.','Choose a folder in Plugins → My connections → MYBOX settings. Enable Agent access to find filenames and Read MYBOX originals to read supported files.')}</p>
      </>}
      {source==='version' && <>
        <h3>{t('SVN에서 최신 자료를 받고 수정본 보내기','Get updates from SVN and commit your edits')}</h3>
        <ol>
          <li>{t('플러그인에서 SVN을 등록하세요. Google Drive의 작업 폴더를 열고 ‘SVN 연결’에서 같은 프로젝트의 폴더를 고르세요.','Register SVN in Plugins. Open your Google Drive working folder and select the matching project directory under Connect SVN.')}</li>
          <li>{t('‘받을 변경’에서 최신 파일을 골라 가져오세요. 양쪽에서 고친 파일은 먼저 차이를 확인하세요. 가져올 때는 Google Drive 쓰기 권한이 필요해요.','Choose incoming changes to download. Check files edited on both sides first. Receiving files requires Google Drive write access.')}</li>
          <li>{t('수정한 파일은 ‘보낼 변경’에서 선택하세요. 커밋 권한이 있으면 변경 이유를 적고 내용을 검토한 뒤 승인하세요. 커밋은 수정본을 SVN에 새 버전으로 저장하는 일이에요.','Select outgoing files, add a message, review and approve. A commit saves a new version in SVN and requires commit permission.')}</li>
        </ol>
        {team!==false&&<p>{t('어시스턴트에게 비교를 맡기려면 연결 폴더의 에이전트 검토를 허용하세요. 커밋은 본인이 웹에서 승인해야 실행돼요.','Allow agent review on the linked folder to compare changes. You approve each commit on the web.')}</p>}
        <h3>{t('GitLab에서 남은 일 확인하기','Review open work in GitLab')}</h3>
        <p>{t('GitLab 서버 주소와 읽기 전용 토큰(read_api)을 연결 창에 입력하세요. 내 연결에서 프로젝트를 연결하고 ‘에이전트 조회’를 켜면 이슈와 코드 변경 이력을 확인할 수 있어요.','Enter the server URL and a read-only token (read_api) in the GitLab connection form. Link the project in My connections and enable Agent access to review issues and code changes.')}</p>
      </>}
      {source==='mail' && <>
        <h3>{t('견적 요청을 찾아 답장하기','Reply to a quote request')}</h3>
        <ol>
          <li>{t('플러그인에서 비즈비 또는 네이버 메일을 연결하고 메일 열람을 허용하세요.','Connect Bizbee or NAVER Mail in Plugins and allow mail reading.')}</li>
          <li>{team===false?t('팀 공간이 없어도 내가 허용한 비즈비 메일을 검색할 수 있어요. 이전에 GitLab만 승인했다면 Cibo Drive를 다시 연결하세요.','You can search enabled Bizbee accounts without team access. Reconnect Cibo Drive if you previously approved GitLab only.'):t('보낸 사람이나 기간을 알려 주면 어시스턴트가 메일을 찾을 수 있어요. 첨부 내용도 필요하면 첨부파일 읽기를 허용하세요.','Give the assistant a sender or date range. Enable attachment reading if you need it to review attachments.')}</li>
          <li>{t('보내려면 ‘승인 후 메일 발송 허용’을 켜세요. 받는 사람과 첨부파일을 확인하고 웹에서 승인하세요. 채팅 발송을 허용한 연결에서는 채팅에서 승인할 수 있어요.','Enable sending after approval. Check recipients and attachments before approving on the web. Connections authorized for chat sending can use chat approval.')}</li>
        </ol>
      </>}
      {openPlugins&&source!=='team'&&<button type="button" className="guide-shortcut" onClick={()=>openPlugins(category)}>
        {source==='version'?t('버전 관리 연결하기','Connect version control'):source==='mail'?t('메일 연결하기','Connect mail'):t('개인 저장소 연결하기','Connect personal storage')} <ArrowRight size={16}/>
      </button>}
      {(team!==false||source==='version'||source==='personal')&&<div className="guide-example"><MessagesSquare size={19} aria-hidden/><div>
        <strong>{t('이렇게 물어보세요','Try asking')}</strong><p>{question[source]}</p>
      </div></div>}
    </div>
  </div>;
}

export function ConnectionPath(){
  const {label:t}=useDriveLocale();
  return <div className="label-story">
    <img src="/guide-label.webp" alt={t('공통 라벨로 팀과 개인 자료, 버전 관리, 메일을 연결하는 모습','A label brings together team and personal files, version control and mail')}/>
    <div><h2>{t('같은 라벨을 붙이고 한 번에 물어보세요','One question across your project')}</h2>
      <p>{t('팀 폴더와 개인 MYBOX 폴더, Google Drive의 SVN 연결 폴더, GitLab 프로젝트에 같은 ‘OOO 프로젝트’ 라벨을 붙이세요. 팀 공간에서 어시스턴트가 읽도록 허용한 자료를 함께 찾을 수 있어요.','Tag a team folder, personal MYBOX folder, Google Drive folder linked to SVN and GitLab project with the same project label. A team connection can find authorized sources together.')}</p>
      <p>{t('파일이나 폴더의 ⋯ → 라벨 관리에서 같은 라벨을 고르세요. GitLab은 프로젝트의 라벨 지정에서 선택하세요. 메일은 라벨 이름이나 별칭으로 검색해요.','Use ⋯ → Manage labels on files or folders and Assign labels on the GitLab project. Mail search uses the label name or aliases.')}</p>
      <div className="label-flow">
        <span>{t('팀 · 개인 · 버전 관리 · 메일','Team · Personal · Versions · Mail')}</span>
        <ArrowRight size={15} aria-hidden/><strong>{t('OOO 프로젝트','OOO Project')}</strong>
        <ArrowRight size={15} aria-hidden/><span>{t('어시스턴트 답변','Assistant answer')}</span>
      </div>
      <blockquote>{t('“OOO 프로젝트 회의록과 개인 폴더의 일정표를 찾아줘. SVN 변경 내역과 GitLab 이슈, 관련 메일까지 보고 아직 안 끝난 일을 정리해 줘.”','“Find the meeting notes and schedule for the “OOO Project” label. Check SVN changes, GitLab issues and related email, then list unfinished work.”')}</blockquote>
    </div>
  </div>
}
