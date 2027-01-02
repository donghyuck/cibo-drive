import {ButtonGroup, Dropdown} from '../../shared/ui/ui-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {MailDialog} from '../mail/mail-approval';
import {SvnFileCommit} from '../svn/svn-commit';
import {LabelButton} from './drive-labels';
import {downloadZip} from '../workspace/download-zip';
import {useState} from 'react';
import {Mail,Download,Eye,FolderInput,Link,Share2,RefreshCw,X} from 'lucide-react';
import {api,filePreviewUrl,post} from '../../shared/api/drive-api';
import type {Folder} from './file-browser';

type Item=Folder['entries'][number];
type Destination={id:string;path:string[]};
export function TeamSelectionActions({items,share,writable,reprocess,clear,open,folderId,rootId,refresh,notify}:{
  share:(item:Item)=>void;
  items:Item[];writable:boolean;reprocess?: (ids:string[])=>Promise<void>;clear:()=>void;
  open:(item:Item)=>void;folderId:string;rootId:string;refresh:()=>Promise<void>;notify:(message:string)=>void;
}){
  const {t:localizedUi,language}=useUiLocale();

  const [busy,setBusy]=useState(false);
  const [places,setPlaces]=useState<Destination[]>();
  const [target,setTarget]=useState('');
  const [senders,setSenders]=useState<{id:string;address:string;provider:string}[]>([]);
  const files=items.every(item=>!item.folder);
  const sameRoot=new Set(items.map(item=>item.ancestor_ids?.[0] ?? rootId)).size===1;
  const single=items.length===1?items[0]:undefined;
  async function run(action:()=>Promise<void>){
    if(busy)return;
    setBusy(true);
    try{await action()}catch(error){notify((error as Error).message)}finally{setBusy(false)}
  }
  async function destinations(){
    if(places){setPlaces(undefined);return}
    const result:Destination[]=await api('destinations/'+items[0].id);
    setPlaces(result.filter(p=>items.some(i=>(i.parent_id??folderId)!==p.id)));setTarget('');
  }
  async function move(){
    let completed=0;
    try{
      for(const item of items){
        const expectedParent=item.parent_id??folderId;
        if(expectedParent===target)continue;
        await post('entries/'+item.id+'/move',{parent:target,expectedParent});completed++;
      }
      clear();notify(completed+'개 파일을 이동했습니다.');
    }catch(error){throw Error(completed+'개 이동 완료 · '+(error as Error).message)}
    finally{await refresh()}
  }
  return <><ButtonGroup className="td-selection" label={localizedUi("ui.selected-item-actions")}>
    <button disabled={busy} onClick={clear}><X size={15}/>{items.length}{language==='en'&&items.length===1?' item · Clear selection':<LocalizedUiText id="ui.items-clear-selection" englishLeadingSpace/>}</button>
    {single && <button onClick={()=>open(single)}><Eye size={15}/>{single.folder?localizedUi("ui.open-folder-2"):localizedUi("ui.preview")}</button>}
    <LabelButton items={items}/>
    <SvnFileCommit items={items}/>
    {files && process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW!=='true' && <button disabled={busy} onClick={()=>void run(async()=>{
      if(items.length>10)throw new Error('메일에 첨부할 파일을 10개 이하로 선택하세요.');
      const [catalog,ready]=await Promise.all([api('personal-mail'),api('personal-mail/sending')]);
      const available=catalog.connections.filter((c:{provider:string;sendEnabled:boolean})=>c.sendEnabled&&ready[c.provider]);
      if(!available.length)throw new Error('플러그인 → 내 연결에서 메일 계정의 승인 후 발송을 허용하세요.');
      setSenders(available);
    })}><Mail size={15}/><LocalizedUiText id="ui.send-by-email"/></button>}
    {files && <button disabled={busy} onClick={()=>void run(async()=>{await navigator.clipboard.writeText(items.map(i=>new URL(filePreviewUrl(i.id),location.origin).href).join('\n'));notify('링크를 복사했습니다.')})}><Link size={15}/><LocalizedUiText id="ui.copy-link"/></button>}
    {files && single && writable && <button disabled={busy} onClick={()=>share(single)}><Share2 size={15}/><LocalizedUiText id="ui.external-sharing"/></button>}
    {files && (single?<a href={'/api/files/'+single.id} download={single.name}><Download size={15}/><LocalizedUiText id="ui.download"/></a>:<button disabled={busy} onClick={()=>void run(()=>downloadZip(items.map(i=>({name:i.name,path:'files/'+encodeURIComponent(i.id)})),'팀 문서.zip'))}><Download size={15}/><LocalizedUiText id="ui.download-zip-2"/></button>)}
    {files && writable && sameRoot && <button disabled={busy} aria-expanded={!!places} onClick={()=>void run(destinations)}><FolderInput size={15}/><LocalizedUiText id="ui.move"/></button>}
    {files && reprocess && <button disabled={busy || items.length>30} onClick={()=>void run(()=>reprocess(items.map(i=>i.id)))}><RefreshCw size={15}/><LocalizedUiText id="ui.re-extract-document-information-and-keywords"/></button>}
    {places && <form onSubmit={e=>{e.preventDefault();void run(move)}}>
      <Dropdown aria-label={localizedUi("ui.destination-folder")} value={target} onChange={e=>setTarget(e.target.value)}><option value=""><LocalizedUiText id="ui.select-destination-folder"/></option>{places.map(p=><option key={p.id} value={p.id}>{p.path.join(' / ')}</option>)}</Dropdown>
      <button disabled={!target || busy}><LocalizedUiText id="ui.move-here"/></button>
    </form>}
  </ButtonGroup>
  {senders.length>0&&<MailDialog connection={senders[0]} senders={senders} initialFiles={items.map(({id,name,size})=>({id,name,size:size??null,folder:false}))} close={()=>setSenders([])}/>}</>;
}
