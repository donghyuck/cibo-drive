import {useEffect,useRef,useState} from 'react';
import {ArrowRight,GitBranch,RefreshCw,Settings2,Folder} from 'lucide-react';
import {DocumentIcon} from './document-art';
import {DriveFolderIcon} from './drive-folder-icon';
import {api,post} from './drive-api';
import {RepositoryPicker} from './empty-team-folder';
import type {SyncSettings} from './svn-directory-picker';
import {CloseButton} from './workspace-buttons';
import {useDriveLocale} from './drive-language';

type Item={path:string;folder:boolean;size:number};
type Change=Item&{action:'create'|'update'|'delete';reason:string|null};
type Preview={token:string;items:Item[];changes:Change[];batch:string[]};

function SyncInventory({plan}:{plan:Preview}){
  const {label}=useDriveLocale();
  const changes=new Map(plan.changes.map(c=>[c.path,c]));
  const queued=new Set(plan.changes.filter(c=>!c.reason).map(c=>c.path));
  const items=plan.items?[...plan.items,...plan.changes.filter(c=>c.action==='delete')]:plan.changes;
  const priority=(path:string)=>queued.has(path)?0:changes.has(path)?1:2;
  items.sort((a,b)=>priority(a.path)-priority(b.path)||a.path.localeCompare(b.path));
  if(!items.length)return <p>{label('파일이 없습니다.','No files.')}</p>;
  return <div className="sync-inventory" role="region" aria-label={label('동기화 파일 목록 스크롤','Scrollable sync file list')} tabIndex={0}><table aria-label={label('동기화 파일 목록','Sync file list')}><thead><tr>
    <th>{label('이름','Name')}</th><th>{label('크기','Size')}</th><th>{label('상태','Status')}</th>
  </tr></thead><tbody>{items.map(item=>{
    const change=changes.get(item.path),cut=item.path.lastIndexOf('/');
    const name=item.path.slice(cut+1);
    const action=change&&{create:label('생성 예정','Create'),update:label('변경 예정','Update'),delete:label('휴지통 이동 예정','Move to trash')}[change.action];
    const state=!change?'current':change.reason?'blocked':change.action;
    const status=!change?label('동기화됨','Synced'):change.reason?label('제외','Skipped'):action;
    return <tr key={item.path}><td><div>
      <span className="sync-item-icon">{item.folder?<DriveFolderIcon size={26}/>:<DocumentIcon name={name}/>}</span>
      <span>{name}{cut>=0&&<small>{item.path.slice(0,cut)}</small>}</span></div></td>
      <td>{item.folder||change?.action==='delete'?'—':item.size<1024?item.size+' B':item.size<1048576?Math.ceil(item.size/1024)+' KB':(item.size/1048576).toFixed(1)+' MB'}</td><td><span className="sync-state" data-state={state}>{status}</span>{change?.reason&&<small>{change.reason}</small>}</td></tr>
  })}</tbody></table></div>;
}
function SyncSummary({plan}:{plan:Preview}){
  const {label}=useDriveLocale();
  const excluded=plan.changes.filter(item=>item.reason).length;

  const current=(plan.items??[]).length-plan.changes.filter(item=>item.action!=='delete').length;
  return <div className="sync-summary" aria-live="polite">
    <span>{label('동기화됨','Synced')} <b>{current}</b></span>
    <span>{label('반영 예정','To apply')} <b>{plan.changes.length-excluded}</b></span>
    {excluded>0&&<span>{label('제외','Skipped')} <b>{excluded}</b></span>}
  </div>;
}

export function SvnFolderActions({id,source,destination,updated}:{id:string;source:string;destination:string;updated:()=>void}){
  const {label}=useDriveLocale();
  const [mode,setMode]=useState<'settings'|'sync'|null>(null),[ready,setReady]=useState<SyncSettings>();
  const [plan,setPlan]=useState<Preview>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(''),dialog=useRef<HTMLDialogElement>(null);
  const [progress,setProgress]=useState(0);
  const [retry,setRetry]=useState(0);
  const [includeHidden,setIncludeHidden]=useState(false);
  const [includeSubfolders,setIncludeSubfolders]=useState(true);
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
    api(url,{...(mode==='sync'&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({includeHidden,includeSubfolders})}),signal:controller.signal}).then(data=>{
      if(controller.signal.aborted)return;
      if(mode==='sync')setPlan(data);else if(data.settings)setReady(data.settings);else setError(label('연결이 해제되었습니다.','Connection removed.'));
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message)});
    return ()=>controller.abort();
  },[id,mode,retry,includeHidden,includeSubfolders]); // Locale changes do not restart an in-flight sync preview.
  const total=plan?.changes.filter(change=>!change.reason).length??0;
  async function apply(){
    if(!plan||busy||!total)return;
    setBusy(true);
    setProgress(0);
    setError('');
    setNotice('');
    let completed=0;
    let next:{token:string;after?:string}|null={token:plan.token};
    try{
      while(next&&completed<total){
        const result:{applied:number;next?:{token:string;after:string}|null}=await post(
          'svn-folder-sync/'+id+'/apply',{...next,includeHidden,includeSubfolders});
        if(!result.applied)break;
        completed+=result.applied;
        setProgress(completed);
        next=result.next??null;
      }
      if(completed!==total)throw new Error(label('남은 변경을 다시 확인하세요.','Review remaining changes.'));
      setNotice(label(`${completed}개 항목을 반영했습니다.`,`Applied ${completed} changes.`));
      setMode(null);
    }catch(e){
      const message=(e as Error).message;
      setError(label(`${total}개 중 ${completed}개 반영 확인 후 중단했습니다. `,`Stopped after confirming ${completed} of ${total}. `)+message);
      setPlan(undefined);
    }finally{
      setBusy(false);
      updated();
    }
  }
  return <div className="svn-folder-actions">
    <button type="button" onClick={()=>{setNotice('');setMode('settings')}}><Settings2 size={15}/>{label('설정 편집','Edit settings')}</button>
    <button type="button" onClick={()=>{setNotice('');setIncludeHidden(false);setIncludeSubfolders(true);setPlan(undefined);setMode('sync')}}><RefreshCw size={15}/>{label('동기화','Sync')}</button>
    {notice&&<small role="status">{notice}</small>}
    {mode&&<dialog ref={dialog} className="folder-repository-status svn-sync-dialog" data-sync={mode==='sync'||undefined} aria-label={mode==='sync'?label('SVN 동기화','SVN sync'):label('SVN 연결 설정','SVN settings')}
      onCancel={e=>{e.preventDefault();if(!busy)setMode(null)}}>
      <header><h2>{mode==='sync'?label('SVN에서 팀 폴더로 동기화','Sync from SVN to team folder'):label('SVN 연결 설정','SVN settings')}</h2>
        <CloseButton autoFocus disabled={busy} label={label('닫기','Close')} onClick={()=>setMode(null)}/></header>
      {mode==='sync'&&<>
        <div className="sync-route"><span><GitBranch size={15} aria-hidden/>{source}</span><ArrowRight size={15} aria-hidden/><span><Folder size={15} aria-hidden/>{destination}</span></div>
        <div className="sync-scope" role="group" aria-label={label('동기화 범위','Sync scope')}><strong>{label('동기화 범위','Sync scope')}</strong>
          <label><input type="checkbox" disabled={busy} checked={includeSubfolders} onChange={e=>{setPlan(undefined);setError('');setIncludeSubfolders(e.target.checked)}}/>{label('하위 폴더 포함','Include subfolders')}</label>
          <label><input type="checkbox" disabled={busy} checked={includeHidden} onChange={e=>{setPlan(undefined);setError('');setIncludeHidden(e.target.checked)}}/>{label('숨김 파일·폴더 포함','Include hidden files and folders')}</label>
        </div></>}
      {mode==='sync'&&notice&&<small role="status">{notice}</small>}
      {error?<><p role="alert">{error}</p><button onClick={()=>setRetry(n=>n+1)}>{label('다시 확인','Check again')}</button></>
        :mode==='settings'&&ready?<RepositoryPicker folderId={id} saved={ready} onSave={()=>{setMode(null);updated()}}/>
        :mode==='sync'&&plan?<><SyncSummary plan={plan}/>
          <SyncInventory plan={plan}/>
          <footer className="sync-footer">
            {busy&&<progress aria-label={label('동기화 진행률','Sync progress')} value={progress} max={total}/>}
            <button className="primary" disabled={busy||!total} onClick={apply}>{busy?label(`동기화 중 ${progress} / ${total}`,`Syncing ${progress} / ${total}`):label('변경 반영','Apply changes')}</button></footer></>
        :<p role="status">{label('불러오는 중…','Loading…')}</p>}
    </dialog>}
  </div>
}
