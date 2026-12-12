import {useEffect,useRef,useState} from 'react';
import {RefreshCw,Settings2} from 'lucide-react';
import {api,post} from './drive-api';
import {RepositoryPicker} from './empty-team-folder';
import type {SyncSettings} from './svn-directory-picker';
import {CloseButton} from './workspace-buttons';
import {useDriveLocale} from './drive-language';

type Preview={token:string;changes:{path:string;action:'create'|'update'|'delete';folder:boolean;reason:string|null}[];batch:string[]};
export function SvnFolderActions({id,updated}:{id:string;updated:()=>void}){
  const {label}=useDriveLocale();
  const [mode,setMode]=useState<'settings'|'sync'|null>(null),[ready,setReady]=useState<SyncSettings>();
  const [plan,setPlan]=useState<Preview>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(''),dialog=useRef<HTMLDialogElement>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    if(!mode)return;
    const panel=dialog.current!;
    panel.showModal();
    return ()=>panel.close();
  },[mode]);
  useEffect(()=>{
    if(!mode)return;
    const controller=new AbortController();
    setError('');setPlan(undefined);setReady(undefined);
    const url=mode==='sync'?'svn-folder-sync/'+id+'/preview':'personal-svn/folders/'+id+'/settings';
    api(url,{method:mode==='sync'?'POST':'GET',signal:controller.signal}).then(data=>{
      if(controller.signal.aborted)return;
      if(mode==='sync')setPlan(data);else if(data.settings)setReady(data.settings);else setError(label('연결이 해제되었습니다.','Connection removed.'));
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message)});
    return ()=>controller.abort();
  },[id,mode,retry]); // Locale changes do not restart an in-flight sync preview.
  async function apply(){
    if(!plan||busy)return;
    setBusy(true);setError('');
    try{
      const result=await post('svn-folder-sync/'+id+'/apply',{token:plan.token});
      setNotice(label(`${result.applied}개 항목을 반영했습니다.`,`Applied ${result.applied} changes.`));
      setMode(null);updated();
    }catch(e){setError((e as Error).message);setPlan(undefined)}finally{setBusy(false)}
  }
  return <div className="svn-folder-actions">
    <button type="button" onClick={()=>{setNotice('');setMode('settings')}}><Settings2 size={15}/>{label('설정 편집','Edit settings')}</button>
    <button type="button" onClick={()=>{setNotice('');setMode('sync')}}><RefreshCw size={15}/>{label('동기화','Sync')}</button>
    {notice&&<small role="status">{notice}</small>}
    {mode&&<dialog ref={dialog} className="folder-repository-status svn-sync-dialog" aria-label={mode==='sync'?label('SVN 동기화','SVN sync'):label('SVN 연결 설정','SVN settings')}
      onCancel={e=>{e.preventDefault();if(!busy)setMode(null)}}>
      <header><h2>{mode==='sync'?label('SVN에서 팀 폴더로 동기화','Sync from SVN to team folder'):label('SVN 연결 설정','SVN settings')}</h2>
        <CloseButton autoFocus disabled={busy} label={label('닫기','Close')} onClick={()=>setMode(null)}/></header>
      {error?<><p role="alert">{error}</p><button onClick={()=>setRetry(n=>n+1)}>{label('다시 확인','Check again')}</button></>
        :mode==='settings'&&ready?<RepositoryPicker folderId={id} saved={ready} onSave={()=>{setMode(null);updated()}}/>
        :mode==='sync'&&plan?<><p>{plan.changes.length?label(`이번 반영 ${plan.batch.length}개 / 전체 변경 ${plan.changes.length}개`,`${plan.batch.length} to apply / ${plan.changes.length} changes`):label('최신 상태입니다.','Up to date.')}</p>
          <ul className="svn-sync-changes">{plan.changes.map(c=><li key={c.path}><strong>{c.path}</strong>
            <span>{c.reason??(!plan.batch.includes(c.path)?label('다음 차례','Next batch'):({create:'생성',update:'변경',delete:'휴지통 이동'}[c.action]))}</span></li>)}</ul>
          {!!plan.batch.length&&<button className="primary" disabled={busy} onClick={apply}>{busy?label('동기화 중…','Syncing…'):label('변경 반영','Apply changes')}</button>}</>
        :<p role="status">{label('불러오는 중…','Loading…')}</p>}
    </dialog>}
  </div>
}
