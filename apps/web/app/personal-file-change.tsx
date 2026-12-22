import { UiMessage, useDriveLocale as useUiLocale, UiText as LocalizedUiText } from './drive-language';
import {useEffect,useRef,useState} from 'react';
import {api} from './drive-api';

type Item={id:string;name:string;trashVersion?:string|null};
type Place={id:string;name:string;folder:boolean};
type Listing={entries:Place[];cursor:string|null};

export function PersonalFileChange({mode,items,path,root,close,changed}:{mode:'name'|'move';items:Item[];path:string;root:Place;close:()=>void;changed:(ids:string[],message?:string)=>void}){
  const {t:localizedUi}=useUiLocale();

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
  return <dialog ref={dialog} className="ux-dialog" aria-label={mode==='name'?localizedUi("ui.rename"):localizedUi("ui.move-file")} onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <form onSubmit={e=>{e.preventDefault();void submit()}}><h2>{mode==='name'?localizedUi("ui.rename"):localizedUi("ui.move-file")}</h2>
      {mode==='name'?<label><LocalizedUiText id="ui.filename"/><input autoFocus value={name} required maxLength={200} onChange={e=>setName(e.target.value)}/></label>:
        <><p>{trail.map(i=>i.name).join(' / ')}</p>
          {trail.length>1 && <button type="button" disabled={busy} onClick={()=>setTrail(trail.slice(0,-1))}><LocalizedUiText id="ui.parent-folder"/></button>}
          {listing?.entries.filter(i=>i.folder).map(i=><button type="button" disabled={busy} key={i.id} onClick={()=>setTrail([...trail,i])}>{i.name}</button>)}
          {listing?.cursor && <button type="button" disabled={busy} onClick={async()=>{
            setBusy(true);try{const next:Listing=await api(folderUrl(listing.cursor!));setListing({entries:[...listing.entries,...next.entries],cursor:next.cursor})}catch(e){setError((e as Error).message)}finally{setBusy(false)}
          }}><LocalizedUiText id="ui.load-more"/></button>}</>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <footer><button type="button" disabled={busy} onClick={close}><LocalizedUiText id="ui.close"/></button>
        <button disabled={busy || (mode==='move'?!listing:!name.trim())}>{mode==='move'?localizedUi("ui.move-here"):localizedUi("ui.save-name")}</button></footer>
    </form>
  </dialog>;
}
