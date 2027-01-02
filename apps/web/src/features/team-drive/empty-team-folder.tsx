import {useEffect, useId, useRef, useState} from 'react';
import {Check, ChevronDown, ChevronRight, Folder, GitBranch, Link2, Upload} from 'lucide-react';
import {useDriveLocale} from '../../shared/i18n/drive-language';
import {SvnDirectoryPicker,type SyncSettings} from '../svn/svn-directory-picker';
import {api} from '../../shared/api/drive-api';
import {CloseButton} from '../../shared/ui/workspace-buttons';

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

export function RepositoryPicker({folderId,saved,onSave,importing=false}:{folderId:string;importing?:boolean;saved:SyncSettings|null;onSave:(value:SyncSettings)=>void}) {
  const {label}=useDriveLocale();
  const [svn,setSvn]=useState(Boolean(saved));
  const [menu,setMenu]=useState<'provider'|'repo'|null>(saved?null:'provider');
  const [repos,setRepos]=useState<Repository[]>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  const [selected,setSelected]=useState<Repository|undefined>(saved?{id:saved.connectionId,address:saved.address,username:''}:undefined);
  const [step,setStep]=useState<1|2|3>(saved?3:1);
  const [path,setPath]=useState<string|null>(saved?.path??null);
  const [rights,setRights]=useState({create:saved?.create??false,update:saved?.update??false,delete:saved?.delete??false});
  const [push,setPush]=useState(saved?.push??{create:false,update:false,delete:false});
  const [saving,setSaving]=useState(false);
  const [saveError,setSaveError]=useState('');
  async function persist(){
    if(!selected || path===null || saving)return;
    setSaving(true);setSaveError('');
    try{
      const response=await api('personal-svn/folders/'+folderId+(importing?'/import':'/settings'),{method:importing?'POST':'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({connectionId:selected.id,path,...rights,push})});
      onSave(response.settings);
    }catch(reason){setSaveError((reason as Error).message)}finally{setSaving(false)}
  }
  const repoTrigger=useRef<HTMLButtonElement>(null);
  const providerTrigger=useRef<HTMLButtonElement>(null);
  const prefix=useId();
  useEffect(()=>{
    if(!svn||saved)return;
    const controller=new AbortController();
    api('personal-svn',{signal:controller.signal}).then(catalog=>{
      if(!controller.signal.aborted)setRepos(catalog.connections);
    }).catch(()=>{if(!controller.signal.aborted)setError(true)});
    return ()=>controller.abort();
  },[svn,attempt,saved]);
  useEffect(()=>{
    if(menu==='repo')repoTrigger.current?.focus();
  },[menu]);
  const logo=(icon:string)=><img src={'/providers/'+icon+'.svg'} alt="" width={18} height={18} data-provider={icon}/>;
  function toggle(next:'provider'|'repo') {setStep(selected?2:1);setSaveError('');setMenu(menu===next?null:next)}
  return <div className="repository-picker" onKeyDown={e=>{
    if(e.key==='Escape'&&menu){e.preventDefault();e.stopPropagation();(menu==='repo'?repoTrigger:providerTrigger).current?.focus();setMenu(null)}
  }}>
    {saved?<div className="svn-fixed-path" aria-label={label('고정된 연결 경로','Linked path')}>
      {logo('subversion')}<strong>SVN</strong><ChevronRight size={15} aria-hidden/><GitBranch size={16} aria-hidden/>
      <strong>{repositoryName(saved.address)}</strong><ChevronRight size={15} aria-hidden/><Folder size={16} aria-hidden/><span>{saved.path||'/'}</span>
    </div>:<nav aria-label={label('저장소 연결 경로','Repository connection path')}>
      <button ref={providerTrigger} disabled={saving} type="button" aria-controls={prefix+'p'} aria-expanded={menu==='provider'} onClick={()=>toggle('provider')}>
        {svn?logo('subversion'):<Link2 size={16}/>} {svn?'SVN':label('저장소','Provider')}<ChevronDown size={15}/>
      </button><ChevronRight size={15} aria-hidden/>
      <button ref={repoTrigger} type="button" disabled={!svn||saving} aria-controls={prefix+'r'} aria-expanded={menu==='repo'} onClick={()=>toggle('repo')}>
        <GitBranch size={16}/><span>{selected?repositoryName(selected.address):label('리포지토리','Repository')}</span><ChevronDown size={15}/>
      </button>
    </nav> }
    {menu==='provider'&&<div className="repository-options" id={prefix+'p'} role="group" aria-label={label('저장소 선택','Choose provider')}>
      {providers.map(({name,icon})=><button key={icon} type="button" disabled={name!=='SVN'} aria-pressed={name==='SVN'&&svn}
        onClick={()=>{setStep(1);setSvn(true);setMenu('repo')}}>{logo(icon)}<span><strong>{name}</strong><small>{name==='SVN'?'Apache Subversion':label('플러그인 준비 중','Plugin coming soon')}</small></span>{name==='SVN'&&svn&&<Check size={16}/>}</button>)}
    </div>}
    {menu==='repo'&&<div className="repository-options" id={prefix+'r'} role="group" aria-label={label('리포지토리 선택','Choose repository')}>
      {error?<><p role="alert">{label('리포지토리를 불러오지 못했습니다.','Could not load repositories.')}</p><button type="button" onClick={()=>{setError(false);setAttempt(n=>n+1)}}>{label('다시 시도','Retry')}</button></>
        :!repos?<p role="status">{label('불러오는 중…','Loading…')}</p>
        :!repos.length?<p>{label('플러그인에서 SVN 리포지토리를 먼저 등록하세요.','Register an SVN repository in Plugins first.')}</p>
        :repos.map(repo=><button type="button" key={repo.id} aria-pressed={selected?.id===repo.id} onClick={()=>{if(repo.id!==selected?.id){setPath(null);setRights({create:false,update:false,delete:false})}setSelected(repo);setStep(2);setMenu(null);repoTrigger.current?.focus()}}>
          <GitBranch size={16}/><span><strong>{repositoryName(repo.address)}</strong><small>{repo.address}{repo.username?' · '+repo.username:''}</small></span>{selected?.id===repo.id&&<Check size={16}/>}</button>)}
    </div>}
    {selected&&!menu&&<>
      {step===2&&<section><h3>{label('동기화 폴더 선택','Choose sync folder')}</h3>
        <ul className="svn-folder-tree"><SvnDirectoryPicker key={selected.id} root connectionId={selected.id} name={repositoryName(selected.address)} path="" selected={path} select={setPath}/></ul>
      </section>}
      {step===3&&<section><h3>{label('동기화 권한','Sync permissions')}</h3><p className="svn-path">{selected.address.replace(/\/$/,'')}/{path}</p>
        <p>{label('동기화할 때 허용할 작업을 선택하세요. 모두 끄면 모든 변경을 차단합니다.','Choose allowed sync operations. Turn all off to block all changes.')}</p>
        {importing&&<p>{label('현재 위치에 생성할 폴더','Folder to create here')} · <strong>{path?path.split('/').pop():repositoryName(selected.address)}</strong></p>}
        <div className="svn-direction-rights">
          {[{title:label('SVN → 팀 드라이브 · 가져오기','SVN → Team Drive · Pull'),value:rights,change:setRights},
            {title:label('팀 드라이브 → SVN · 커밋','Team Drive → SVN · Commit'),value:push,change:setPush}].map(({title,value,change})=>
          <fieldset key={title} className="svn-rights" disabled={saving}><legend>{title}</legend>
            {(['create','update','delete'] as const).map((action,i)=><label key={action}><input type="checkbox" checked={value[action]}
              onChange={e=>change({...value,[action]:e.target.checked})}/>{label(['생성','변경','삭제'][i],['Create','Update','Delete'][i])}</label>)}
          </fieldset>)}
        </div>
        <p>{label('커밋은 팀 편집자가 본인 SVN 계정으로 승인할 때만 실행됩니다. 이름 변경과 이동에는 생성·삭제 권한이 필요합니다.','Team editors approve commits with their own SVN accounts. Moves and renames require create and delete.')}</p></section>}
      {saveError&&<p role="alert">{saveError}</p>}
      <footer>{!saved&&step>1&&<button disabled={saving} type="button" onClick={()=>{setSaveError('');if(step===3)setStep(2);else setMenu('repo')}}>{label('이전','Back')}</button>}
        <button className="primary" type="button" disabled={saving||(step===2&&path===null)} onClick={()=>step===3?void persist():setStep(step===1?2:3)}>
          {step===3?(importing?label('폴더 생성 및 연결','Create folder and connect'):label('설정 저장','Save settings')):label('다음','Next')}{step<3&&<ChevronRight size={15}/>}</button></footer></>}

  </div>;
}

export function ImportRepositoryDialog({folderId,close,complete}:{folderId:string;close:()=>void;complete:()=>void}){
  const {label}=useDriveLocale();
  const ref=useRef<HTMLDialogElement>(null);
  const title=useId();
  useEffect(()=>{const dialog=ref.current;dialog?.showModal();return ()=>dialog?.close()},[]);
  return <dialog ref={ref} className="folder-repository-status svn-folder-link" aria-labelledby={title} onCancel={event=>{event.preventDefault();close()}}>
    <header><h2 id={title}>{label('SVN 동기화 폴더 연결','Connect SVN sync folder')}</h2>
      <CloseButton autoFocus label={label('닫기','Close')} onClick={close}/></header>
    <RepositoryPicker folderId={folderId} saved={null} importing onSave={complete}/>
  </dialog>;
}

export function EmptyTeamFolder({upload,busy,folderId,empty,linked,updated}:{updated:()=>void;linked:boolean;upload:()=>void;busy:boolean;folderId:string;empty:boolean}) {
  const {label}=useDriveLocale();
  const dialog=useRef<HTMLDialogElement>(null);
  const title=useId();
  const [open,setOpen]=useState(false);
  const [saved,setSaved]=useState<SyncSettings|null>();
  const [loadError,setLoadError]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    if(linked)return;
    const controller=new AbortController();
    api('personal-svn/folders/'+folderId+'/settings',{signal:controller.signal})
      .then(data=>{if(!controller.signal.aborted)setSaved(data.settings)}).catch(e=>{if(!controller.signal.aborted)setLoadError(e.message)});
    return ()=>controller.abort();
  },[folderId,reload,linked]);
  const connected=linked||Boolean(saved);
  const action=connected?label('SVN 연결 설정','SVN connection settings'):label('외부 저장소 연결','External repository connection');
  if(!empty)return null;
  return <section className="empty empty-team-folder">
    {empty&&<span className="empty-icon" data-svn={connected||undefined} aria-hidden="true"><Folder/></span>}
    <h2>{connected?label('연결된 외부 저장소','Linked external repository'):empty?label('폴더가 비어 있습니다','This folder is empty'):label('외부 저장소 연결','External repository connection')}</h2>
    <p>{connected?label('상단 SVN 상태에서 변경 내역을 검토하세요.','Review changes in the SVN status bar.'):empty&&label('파일을 여기에 끌어 놓거나 업로드하세요.','Drop files here or choose files to upload.')}</p>
    <div className="empty-folder-actions">
      <button type="button" className="primary" disabled={busy} onClick={upload}><Upload size={15} aria-hidden/>{label('파일 업로드','Upload files')}</button>
      {(!connected && saved===null) && <button type="button" aria-haspopup="dialog" aria-label={action} onClick={()=>{setOpen(true);dialog.current?.showModal()}}><Link2 size={15} aria-hidden/>{action}</button>}
      {loadError&&<button type="button" onClick={()=>{setLoadError('');setReload(n=>n+1)}}>{label('연결 상태 다시 확인','Retry connection status')}</button>}
    </div>
    <dialog className="folder-repository-status" ref={dialog} onClose={()=>setOpen(false)} aria-labelledby={title}>
      <header><h2 id={title}>{action}</h2>
        <CloseButton autoFocus label={label('닫기','Close')} onClick={()=>dialog.current?.close()}/></header>
      {open&&(loadError?<><p role="alert">{loadError}</p><button type="button" onClick={()=>{setLoadError('');setReload(n=>n+1)}}>{label('다시 시도','Retry')}</button></>
        :saved===undefined?<p role="status">{label('설정 조회 중…','Loading settings…')}</p>:<RepositoryPicker folderId={folderId} saved={saved} onSave={value=>{setSaved(value);dialog.current?.close();updated()}}/>)}
    </dialog>
  </section>;
}
