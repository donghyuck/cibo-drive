import {useEffect, useId, useRef, useState} from 'react';
import {Check, ChevronDown, ChevronRight, Folder, GitBranch, Link2, Upload} from 'lucide-react';
import {useDriveLocale} from './drive-language';
import {api} from './drive-api';
import {CloseButton} from './workspace-buttons';

const providers = [
  {name:'SVN',icon:'subversion'},
  {name:'GitLab',icon:'gitlab'},
  {name:'GitHub',icon:'github'},
] as const;

type Repository = {id:string;address:string;username:string};

function repositoryName(address:string) {
  try {
    const url=new URL(address);
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || url.hostname);
  } catch { return address; }
}

function RepositoryPicker() {
  const {label}=useDriveLocale();
  const [svn,setSvn]=useState(false);
  const [menu,setMenu]=useState<'provider'|'repo'|null>('provider');
  const [repos,setRepos]=useState<Repository[]>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  const [selected,setSelected]=useState<Repository>();
  const [review,setReview]=useState(false);
  const repoTrigger=useRef<HTMLButtonElement>(null);
  const providerTrigger=useRef<HTMLButtonElement>(null);
  const prefix=useId();
  useEffect(()=>{
    if(!svn)return;
    const controller=new AbortController();
    api('personal-svn',{signal:controller.signal}).then(catalog=>{
      if(!controller.signal.aborted)setRepos(catalog.connections);
    }).catch(()=>{if(!controller.signal.aborted)setError(true)});
    return ()=>controller.abort();
  },[svn,attempt]);
  useEffect(()=>{
    if(menu==='repo')repoTrigger.current?.focus();
  },[menu]);
  const logo=(icon:string)=><img src={'/providers/'+icon+'.svg'} alt="" width={18} height={18} data-provider={icon}/>;
  function toggle(next:'provider'|'repo') {setReview(false);setMenu(menu===next?null:next)}
  return <div className="repository-picker" onKeyDown={e=>{
    if(e.key==='Escape'&&menu){e.preventDefault();e.stopPropagation();(menu==='repo'?repoTrigger:providerTrigger).current?.focus();setMenu(null)}
  }}>
    <nav aria-label={label('저장소 연결 경로','Repository connection path')}>
      <button ref={providerTrigger} type="button" aria-controls={prefix+'p'} aria-expanded={menu==='provider'} onClick={()=>toggle('provider')}>
        {svn?logo('subversion'):<Link2 size={16}/>} {svn?'SVN':label('저장소','Provider')}<ChevronDown size={15}/>
      </button><ChevronRight size={15} aria-hidden/>
      <button ref={repoTrigger} type="button" disabled={!svn} aria-controls={prefix+'r'} aria-expanded={menu==='repo'} onClick={()=>toggle('repo')}>
        <GitBranch size={16}/><span>{selected?repositoryName(selected.address):label('리포지토리','Repository')}</span><ChevronDown size={15}/>
      </button>
    </nav>
    {menu==='provider'&&<div className="repository-options" id={prefix+'p'} role="group" aria-label={label('저장소 선택','Choose provider')}>
      {providers.map(({name,icon})=><button key={icon} type="button" disabled={name!=='SVN'} aria-pressed={name==='SVN'&&svn}
        onClick={()=>{setSvn(true);setMenu('repo')}}>{logo(icon)}<span><strong>{name}</strong><small>{name==='SVN'?'Apache Subversion':label('플러그인 준비 중','Plugin coming soon')}</small></span>{name==='SVN'&&svn&&<Check size={16}/>}</button>)}
    </div>}
    {menu==='repo'&&<div className="repository-options" id={prefix+'r'} role="group" aria-label={label('리포지토리 선택','Choose repository')}>
      {error?<><p role="alert">{label('리포지토리를 불러오지 못했습니다.','Could not load repositories.')}</p><button type="button" onClick={()=>{setError(false);setAttempt(n=>n+1)}}>{label('다시 시도','Retry')}</button></>
        :!repos?<p role="status">{label('불러오는 중…','Loading…')}</p>
        :!repos.length?<p>{label('플러그인에서 SVN 리포지토리를 먼저 등록하세요.','Register an SVN repository in Plugins first.')}</p>
        :repos.map(repo=><button type="button" key={repo.id} aria-pressed={selected?.id===repo.id} onClick={()=>{setSelected(repo);setMenu(null);repoTrigger.current?.focus()}}>
          <GitBranch size={16}/><span><strong>{repositoryName(repo.address)}</strong><small>{repo.address}{repo.username?' · '+repo.username:''}</small></span>{selected?.id===repo.id&&<Check size={16}/>}</button>)}
    </div>}
    {selected&&!menu&&(review?<div className="repository-review"><h3>{label('선택한 리포지토리','Selected repository')}</h3><p>{selected.address}</p>
      <p>{label('이 리포지토리의 폴더 탐색과 팀 폴더 동기화는 준비 중입니다.','Folder browsing and team folder sync for this repository are coming soon.')}</p></div>:
      <footer><button className="primary" type="button" onClick={()=>setReview(true)}>{label('다음','Next')}<ChevronRight size={15}/></button></footer>)}
  </div>;
}

export function EmptyTeamFolder({upload,busy}:{upload:()=>void;busy:boolean}) {
  const {label}=useDriveLocale();
  const dialog=useRef<HTMLDialogElement>(null);
  const title=useId();
  const [open,setOpen]=useState(false);
  return <section className="empty empty-team-folder">
    <span className="empty-icon"><Folder aria-hidden/></span>
    <h2>{label('폴더가 비어 있습니다','This folder is empty')}</h2>
    <p>{label('파일을 여기에 끌어 놓거나 업로드하세요.','Drop files here or choose files to upload.')}</p>
    <div className="empty-folder-actions">
      <button type="button" className="primary" disabled={busy} onClick={upload}><Upload size={15} aria-hidden/>{label('파일 업로드','Upload files')}</button>
      <button type="button" aria-haspopup="dialog" aria-label={label('저장소 연결 현황','Repository connection availability')} onClick={()=>{setOpen(true);dialog.current?.showModal()}}><Link2 size={15} aria-hidden/>{label('저장소 연결','Connect repository')}</button>
    </div>
    <dialog className="folder-repository-status" ref={dialog} onClose={()=>setOpen(false)} aria-labelledby={title}>
      <header><h2 id={title}>{label('저장소 연결','Connect repository')}</h2>
        <CloseButton autoFocus label={label('닫기','Close')} onClick={()=>dialog.current?.close()}/></header>
      {open&&<RepositoryPicker/>}
    </dialog>
  </section>;
}
