'use client';
import {DriveTheme} from '../../src/shared/theme/drive-theme';
import {useContext,useRef,useState,useEffect,type ReactNode} from 'react';
import {ArrowRight,ChevronLeft,ChevronRight,Check,Copy,Folder,Link2,MessagesSquare,CalendarDays,X,Maximize2,Mail,GitBranch,ShieldCheck,Tag} from 'lucide-react';
import {useDriveLocale} from '../../src/shared/i18n/drive-language';

const shots = {
  search:['지식 검색 · 초기 계획서와 수정 계획서의 근거 비교','Knowledge search · Compare passages in two plans'],
  copy:['드라이브 간 복사 · MYBOX에서 팀 폴더로','Copy from MYBOX to a team folder'],
  mail:['메일 작성 · 발송 전 받는 사람과 본문 확인','Email · Review the recipient and draft'],
  svn:['SVN · 동기화할 파일과 변경 유형 확인','SVN · Review changes before syncing'],
  plugins:['플러그인 · 저장소와 버전 관리, 메일 연결','Plugins · Storage, version control and mail'],
  start:['Cibo Drive · 로그인 화면','Cibo Drive · Sign in']
} as const;
type Shot=keyof typeof shots;

function Screen({name}:{name:Shot}){
 const {label:l}=useDriveLocale();
 const dialog=useRef<HTMLDialogElement>(null);
 const caption=l(shots[name][0],shots[name][1]);
 const appearance=useContext(DriveTheme)?.appearance;
 const src='/tour/'+(name==='plugins' && appearance==='day'?'plugins-day':name)+'.webp';
 return <figure className={'tour-photo photo-'+name}>
   <button type="button" className="tour-open" aria-label={l('확대','Enlarge')+' · '+caption} onClick={()=>dialog.current?.showModal()}>
     <img src={src} alt={caption} loading="lazy"/><Maximize2 aria-hidden/>
   </button>
   <figcaption>{caption}</figcaption>
   <dialog ref={dialog} aria-label={caption} onClick={e=>{if(e.target===dialog.current)dialog.current.close()}}>
     <button type="button" aria-label={l('닫기','Close')} onClick={()=>dialog.current?.close()}><X/></button>
     <img src={src} alt={caption} loading="lazy"/>
   </dialog>
 </figure>
}

function Gallery({items,title}:{items:Shot[],title:string}){
 const {label:l}=useDriveLocale();
 const ref=useRef<HTMLDivElement>(null);
 const [bounds,setBounds]=useState([true,false]);
 useEffect(()=>{
   const rail=ref.current!;
   function sync(){setBounds([rail.scrollLeft<2,rail.scrollWidth-rail.clientWidth-rail.scrollLeft<2])}
   const observer=new ResizeObserver(sync);
   observer.observe(rail);
   rail.addEventListener('scroll',sync);
   return ()=>{observer.disconnect();rail.removeEventListener('scroll',sync)};
 },[]);
 function shift(dir:number){
   const rail=ref.current!;
   const points=Array.from(rail.children,c=>(c as HTMLElement).offsetLeft-(rail.firstElementChild as HTMLElement).offsetLeft);
   const target=dir>0?points.find(x=>x>rail.scrollLeft+4):points.reverse().find(x=>x<rail.scrollLeft-4);
   rail.scrollTo({left:target??(dir>0?rail.scrollWidth:0)});
 }
 return <div role="group" aria-label={title}>
   <div ref={ref} className="tour-strip">{items.map(name=><Screen key={name} name={name}/>)}</div>
   <div className="tour-controls"><button disabled={bounds[0]} aria-label={l('이전 화면','Previous screen')} onClick={()=>shift(-1)}><ChevronLeft/></button>
   <button disabled={bounds[1]} aria-label={l('다음 화면','Next screen')} onClick={()=>shift(1)}><ChevronRight/></button></div>
 </div>
}

export function Overview(){
 const {t,label:l}=useDriveLocale();
 return <article className="tour archive-about">
  <header className="archive-hero"><div className="archive-intro">
   <h1>{l('흩어진 업무 자료를 하나로 연결하세요','Bring your work together')}</h1>
   <p>{l('팀 문서와 개인 파일, 메일과 개발 이력을 연결하세요. ChatGPT와 Claude에서 허용한 자료를 질문으로 찾고 비교할 수 있습니다.','Connect files, email and development history. Search and compare authorized sources in ChatGPT and Claude.')}</p>
   <div className="archive-actions"><a className="archive-button archive-primary" href="/">{t('public.openDrive')}</a><a className="archive-button" href="/guide">{t('public.guide')}</a></div>
  </div></header>
  <section className="tour-section" id="using-files">
    <div className="tour-heading">
     <strong>{l('Cibo Drive의 문서 검색','Document search')}</strong>
     <h2>{l('필요한 답을 찾고','Find the answer.')}<br/>{l('원문에서 확인하세요.','Check the source.')}</h2>
     <p>{l('파일 이름이 기억나지 않아도 괜찮아요. 팀 문서에서 관련 문장을 찾고, 이전 계획과 달라진 내용을 비교하세요.','Ask a question even if you forget the filename. Compare passages across team documents and open the original.')}</p>
     <a href="/guide#try">{l('첫 질문 해 보기','Ask your first question')} <ArrowRight/></a>
    </div>
    <Gallery title={t('public.feature.search')} items={['search','copy','mail']}/>
  </section>
  <section className="tour-section">
   <div className="tour-heading">
    <strong>{l('파일 관리와 협업','Files and collaboration')}</strong>
    <h2>{l('내가 만든 보고서를','From a personal file')}<br/>{l('팀의 자료로.','to a team resource.')}</h2>
    <p>{l('MYBOX, Google Drive, OneDrive와 팀 폴더 사이에서 파일을 복사하세요. ChatGPT에 첨부한 파일도 허용한 개인 폴더에 저장할 수 있어요.','Copy files between team folders and MYBOX, Google Drive or OneDrive. Save ChatGPT attachments to authorized personal folders.')}</p>
    <a href="/guide#copy">{l('파일 복사 방법','How to copy files')} <ArrowRight/></a>
   </div>
   <Gallery title={t('public.feature.storage')} items={['plugins','svn','copy']}/>
  </section>
  <section className="tour-section">
    <div className="tour-heading project-example">
      <div>
        <strong>{l('프로젝트 라벨','Project labels')}</strong>
        <h2>{l('같은 프로젝트라면','One project.')}<br/>{l('같은 라벨로.','One shared label.')}</h2>
        <p>{l('라벨은 자료에 붙이는 이름표예요. 일정표가 있는 폴더와 메일, 개발 저장소에 ‘Atlas’를 붙여 보세요. 파일을 옮기지 않아도 Atlas 관련 자료를 함께 찾고 비교할 수 있어요.','A label is a shared name. Add “Atlas” to your schedule folder, email and code repository to find and compare related work without moving files.')}</p>
        <a href="/guide#project">{l('프로젝트별로 확인하기','Review a project')} <ArrowRight/></a>
      </div>
      <figure className="label-map" aria-label={l('Atlas 라벨로 연결한 자료 예시','Sources linked by the Atlas label')}>
        <figcaption><Tag aria-hidden="true"/>Atlas</figcaption>
        <ul>
          {([[CalendarDays,l('일정표','Schedule')],[Mail,l('메일','Email')],[GitBranch,l('개발 이력','Code history')]] as const).map(([Icon,title])=>(
            <li key={title}><Icon aria-hidden="true"/>{title}</li>
          ))}
        </ul>
      </figure>
    </div>
    <div className="tour-notes">
      {([['mail',Mail],['project',GitBranch],['access',ShieldCheck]] as const).map(([key,Icon])=>(
        <div key={key}>
          <Icon size={24} aria-hidden="true"/>
          <h3>{t(`public.feature.${key}`)}</h3>
          <p>{t(`public.feature.${key}.body`)}</p>
        </div>
      ))}
    </div>
    <div className="archive-actions tour-end"><a className="archive-button archive-primary" href="/">{t('public.openDrive')}</a></div>
  </section>
 </article>
}
function Example({text}:{text:string}){
 const {label:l}=useDriveLocale();
 const [status,set]=useState('');
 return <div className="cd-example"><span>{text}</span><button type="button" onClick={async()=>{try{await navigator.clipboard.writeText(text);set(l('복사 완료','Copied'))}catch{set(l('직접 선택해 복사하세요','Select text to copy'))}}}><Copy/>{status||l('질문 복사','Copy prompt')}</button></div>
}
type Step={id:string,title:ReactNode,body:ReactNode};
export function Manual({steps,faq}:{steps:Step[],faq:Step[]}){
 const {label:l,t}=useDriveLocale();
 const groups=[
  [Link2,'start',l('처음 연결하기','Get connected'),['start','install','connect']],
  [Folder,'storage',l('자료와 권한','Files and access'),['storage','permissions','mail']],
  [MessagesSquare,'try',l('질문과 파일 복사','Ask and copy'),['try','copy','project']],
  [CalendarDays,'renew',l('연결 관리와 FAQ','Access and FAQ'),['renew','faq']]
 ] as const;
 const extra:Step[]=[
 {id:'copy',title:l('8. 드라이브 간 복사','8. Copy between drives'),body:<>
 <p>{l('웹에서는 팀 폴더를 열고 추가 작업(…) → 드라이브 간 복사를 선택하세요. 복사 방향을 고르고 원본과 저장할 폴더를 확인하세요.','Open a team folder, choose More (…) → Copy between drives, then check the direction, source and destination.')}</p>
 <p>{l('ChatGPT에서 팀 폴더에 저장하려면 폴더 세부 정보 → AI 작업 권한에서 AI 작업 폴더를 선택하고 필요한 권한을 저장하세요. Google Drive와 OneDrive는 복사 창에서 ChatGPT 복사 권한을 켜세요. 연결한 폴더와 하위 폴더에 30분간 적용됩니다.','For ChatGPT, enable the required AI permissions in team folder details and save. For Google Drive or OneDrive, enable ChatGPT copy access in the copy dialog for the connected folder and its children for 30 minutes.')}</p>
 <Example text={l('MYBOX의 주간보고서를 팀 드라이브의 보고서 폴더로 복사해 줘. 같은 이름이 있으면 먼저 물어봐.','Copy the weekly report from MYBOX to the team Reports folder. Ask before replacing.')}/>
 <Example text={l('지금 첨부한 파일을 MYBOX의 보고서 폴더에 새 이름으로 저장해 줘.','Save this attachment under a new name in MYBOX Reports.')}/>
 <p>{l('파일당 최대 8 MiB, 폴더 포함 한 번에 20개, 하위 6단계까지 복사합니다. Google 문서 전용 형식은 제외됩니다. 덮어쓰기는 단일 파일을 확인한 뒤 승인하세요. MYBOX에 저장할 때는 새 이름을 사용하세요.','Up to 8 MiB per file, 20 items including folders and six levels. Google native formats are excluded. Confirm replacements one file at a time. Use a new name in MYBOX.')}</p></>},
 {id:'project',title:l('9. 프로젝트별로 확인하기','9. Review a project'),body:<><p>{l('관련 폴더와 메일, 개발 자료에 같은 라벨을 붙인 뒤 질문에 라벨 이름을 넣으세요.','Apply the same label to related sources and name it in your question.')}</p><Example text={l('Atlas 라벨의 일정표와 GitLab 이슈, SVN 변경 이력, 메일을 비교해 추가 확인이 필요한 일을 알려 줘.','Compare the Atlas schedule, GitLab issues, SVN changes and mail. Flag open questions.')}/></>},
 {id:'faq',title:l('자주 묻는 질문','FAQ'),body:<>{faq.map(item=><div className="faq-group" key={item.id}><h4>{item.title}</h4>{item.body}</div>)}<a href="/support">{t('public.support')}</a></>}
 ];
 const all=[...steps,...extra];
 const pictures:Record<string,Shot>={start:'start',storage:'plugins',try:'search',copy:'copy',mail:'mail',project:'svn'};
 return <article className="tour manual help-document">
  <header className="tour-heading"><h1>{t('public.guide')}</h1><p>{l('로그인 후 드라이브 홈에서 자료를 선택하세요. 연결 상태를 확인하고 첫 질문을 복사할 수 있어요.','Sign in, choose a source on Drive home, check access and copy your first question.')}</p></header>
  <div className="manual-layout">
   <nav aria-label={t('ui.contents')}>{groups.map(([Icon,id,name,ids])=><div key={id}><a href={'#'+id}><Icon size={17}/>{name}</a>{ids.map(key=><a key={key} href={'#'+key}>{all.find(s=>s.id===key)?.title}</a>)}</div>)}</nav>
   <div>{groups.map(([,key,name,ids])=><section className="manual-group" key={key}><h2>{name}</h2>{ids.map(id=>{
    const item=all.find(s=>s.id===id)!;
    return <section key={id} id={id}><h3>{item.title}</h3>{item.body}
     {pictures[id]&&<Screen name={pictures[id]}/>}
     {id==='try'&&<Example text={l('내 연결 상태와 사용할 수 있는 서비스만 알려 줘. 파일은 열지 마.','List my connections and available services without opening any files.')}/>}
     {id==='try'&&<Example text={l('팀 문서에서 다음 발표 날짜를 찾아 원문 링크와 함께 알려 줘.','Find the next presentation date in team documents and cite the source.')}/>}
     {id==='mail'&&<Example text={l('이번 주 받은 메일에서 답장이 필요한 요청만 정리해 줘.','List requests in this week’s inbox that need replies.')}/>}
    </section>
   })}</section>)}</div>
  </div>
 </article>
}
