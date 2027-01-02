import { UiMessage, useDriveLocale as useUiLocale, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import {useEffect,useRef,useState} from 'react';
import {api} from '../../shared/api/drive-api';

type Item={id:string;name:string;trashVersion?:string|null};
type Place={id:string;name:string;folder:boolean};
type Listing={entries:Place[];cursor:string|null};

export function PersonalFileChange({mode,items,path,root,close,changed}:{mode:'name'|'move'|'replace';items:Item[];path:string;root:Place;close:()=>void;changed:(ids:string[],message?:string)=>void}){
  const {t:localizedUi,label}=useUiLocale();
  const [revision,setRevision]=useState<File>();
  const heading=mode==='replace'?label('MYBOX 파일 교체','Replace MYBOX file'):mode==='name'?localizedUi("ui.rename"):localizedUi("ui.move-file");

  const dialog=useRef<HTMLDialogElement>(null);
  const [name,setName]=useState(items[0].name);
  const [trail,setTrail]=useState([root]);
  const [listing,setListing]=useState<Listing>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const dest=trail[trail.length-1];
  function folderUrl(cursor?:string){return path+'/folder?'+new URLSearchParams({root:root.id,folder:dest.id,...(cursor?{cursor}:{})})}
  useEffect(()=>{const el=dialog.current!;el.showModal();return ()=>el.close()},[]);
  useEffect(()=>{
    if(mode!=='move')return;
    const controller=new AbortController();
    setListing(undefined);setError('');
    api(folderUrl(),{signal:controller.signal}).then(v=>{if(!controller.signal.aborted)setListing(v)})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message)});
    return ()=>controller.abort();
  },[path,root.id,dest.id,mode]);
  async function submit(){
    setBusy(true);setError('');
    const done:string[]=[];
    try{
      if(mode==='replace'){
        const item=items[0];
        if(!revision||items.length!==1||revision.name!==item.name||!revision.size||revision.size>16*1024**2)
          throw new Error(label('이름이 같은 16 MiB 이하의 새 파일을 선택하세요.','Select a nonempty file with the same name, up to 16 MiB.'));
        await api(path+'/replace?'+new URLSearchParams({item:item.id,root:root.id,name:item.name}),{
          method:'POST',headers:{'Content-Type':'application/octet-stream','If-Match':item.trashVersion!},body:revision});
        done.push(item.id);
      }else for(const item of items){
        await api(path+'/file-change?'+new URLSearchParams({item:item.id,root:root.id}),{method:'POST',
          headers:{'Content-Type':'application/json','If-Match':item.trashVersion!},body:JSON.stringify(mode==='name'?{name:name.trim()}:{parent:dest.id})});
        done.push(item.id);
      }
      changed(done);close();
    }catch(e){
      const message=(e as Error).message;
      if(done.length){changed(done,done.length+'개 완료 · '+message);close()}else setError(message);
    }
    finally{setBusy(false)}
  }
  return <dialog ref={dialog} className="ux-dialog" aria-label={heading} onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <form onSubmit={e=>{e.preventDefault();void submit()}}><h2>{heading}</h2>
      {mode==='replace'?<><p>{items[0].name}</p><p>{label('기존 내용을 덮어씁니다. 이름이 같은 수정본을 선택하세요. 교체 후 이전 내용을 복구하지 못할 수 있습니다.','This overwrites the original. Select a revision with the same name. You may not be able to recover the previous contents.')}</p>
        <input type="file" required disabled={busy} aria-label={label('수정본','Revised file')} onChange={e=>setRevision(e.target.files?.[0])}/></>:mode==='name'?<label><LocalizedUiText id="ui.filename"/><input autoFocus value={name} required maxLength={200} onChange={e=>setName(e.target.value)}/></label>:
        <><p>{trail.map(i=>i.name).join(' / ')}</p>
          {trail.length>1 && <button type="button" disabled={busy} onClick={()=>setTrail(trail.slice(0,-1))}><LocalizedUiText id="ui.parent-folder"/></button>}
          {listing?.entries.filter(i=>i.folder).map(i=><button type="button" disabled={busy} key={i.id} onClick={()=>setTrail([...trail,i])}>{i.name}</button>)}
          {listing?.cursor && <button type="button" disabled={busy} onClick={async()=>{
            setBusy(true);try{const next:Listing=await api(folderUrl(listing.cursor!));setListing({entries:[...listing.entries,...next.entries],cursor:next.cursor})}catch(e){setError((e as Error).message)}finally{setBusy(false)}
          }}><LocalizedUiText id="ui.load-more"/></button>}</>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <footer><button type="button" disabled={busy} onClick={close}><LocalizedUiText id="ui.close"/></button>
        <button disabled={busy || (mode==='replace'?!revision:mode==='move'?!listing:!name.trim())}>{mode==='replace'?label('원본 교체 확인','Confirm replacement'):mode==='move'?localizedUi("ui.move-here"):localizedUi("ui.save-name")}</button></footer>
    </form>
  </dialog>;
}
