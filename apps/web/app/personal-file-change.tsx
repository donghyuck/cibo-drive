import {useEffect,useRef,useState} from 'react';
import {api} from './drive-api';

type Item={id:string;name:string;trashVersion?:string|null};
type Place={id:string;name:string;folder:boolean};
type Listing={entries:Place[];cursor:string|null};

export function PersonalFileChange({mode,items,path,root,close,changed}:{mode:'name'|'move';items:Item[];path:string;root:Place;close:()=>void;changed:(ids:string[],message?:string)=>void}){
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
      for(const item of items){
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
  return <dialog ref={dialog} className="ux-dialog" aria-label={mode==='name'?'이름 변경':'파일 이동'} onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <form onSubmit={e=>{e.preventDefault();void submit()}}><h2>{mode==='name'?'이름 변경':'파일 이동'}</h2>
      {mode==='name'?<label>파일 이름<input autoFocus value={name} required maxLength={200} onChange={e=>setName(e.target.value)}/></label>:
        <><p>{trail.map(i=>i.name).join(' / ')}</p>
          {trail.length>1 && <button type="button" disabled={busy} onClick={()=>setTrail(trail.slice(0,-1))}>상위 폴더</button>}
          {listing?.entries.filter(i=>i.folder).map(i=><button type="button" disabled={busy} key={i.id} onClick={()=>setTrail([...trail,i])}>{i.name}</button>)}
          {listing?.cursor && <button type="button" disabled={busy} onClick={async()=>{
            setBusy(true);try{const next:Listing=await api(folderUrl(listing.cursor!));setListing({entries:[...listing.entries,...next.entries],cursor:next.cursor})}catch(e){setError((e as Error).message)}finally{setBusy(false)}
          }}>더 불러오기</button>}</>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={close}>닫기</button>
        <button disabled={busy || (mode==='move'?!listing:!name.trim())}>{mode==='move'?'여기로 이동':'이름 저장'}</button></footer>
    </form>
  </dialog>;
}
