import {useState} from 'react';
import {Download,Eye,FolderInput,Link,RefreshCw,X} from 'lucide-react';
import {api,apiResponse,filePreviewUrl,post} from './drive-api';
import type {Folder} from './file-browser';

type Item=Folder['entries'][number];
type Destination={id:string;path:string[]};
export function TeamSelectionActions({items,writable,reprocess,clear,open,folderId,rootId,refresh,notify}:{
  items:Item[];writable:boolean;reprocess?: (ids:string[])=>Promise<void>;clear:()=>void;
  open:(item:Item)=>void;folderId:string;rootId:string;refresh:()=>Promise<void>;notify:(message:string)=>void;
}){
  const [busy,setBusy]=useState(false);
  const [places,setPlaces]=useState<Destination[]>();
  const [target,setTarget]=useState('');
  const files=items.every(item=>!item.folder);
  const sameRoot=new Set(items.map(item=>item.ancestor_ids?.[0] ?? rootId)).size===1;
  const single=items.length===1?items[0]:undefined;
  async function run(action:()=>Promise<void>){
    if(busy)return;
    setBusy(true);
    try{await action()}catch(error){notify((error as Error).message)}finally{setBusy(false)}
  }
  async function download(){
    const {ZipWriter,BlobWriter}=await import('@zip.js/zip.js');
    const zip=new ZipWriter(new BlobWriter('application/zip'),{useWebWorkers:false});
    const names=new Set<string>();
    for(const [index,item] of items.entries()){
      const response=await apiResponse('files/'+encodeURIComponent(item.id));
      if(!response.body)throw Error('원본을 내려받을 수 없습니다.');
      let name=item.name;
      while(names.has(name))name=(index+1)+'-'+name;
      names.add(name);
      await zip.add(name,response.body);
    }
    const url=URL.createObjectURL(await zip.close());
    const link=document.createElement('a');link.href=url;link.download='팀 문서.zip';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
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
  return <div className="td-selection" role="group" aria-label="선택한 항목 작업">
    <button disabled={busy} onClick={clear}><X size={15}/>{items.length}개 선택 해제</button>
    {single && <button onClick={()=>open(single)}><Eye size={15}/>{single.folder?'폴더 열기':'미리보기'}</button>}
    {files && <button disabled={busy} onClick={()=>void run(async()=>{await navigator.clipboard.writeText(items.map(i=>new URL(filePreviewUrl(i.id),location.origin).href).join('\n'));notify('링크를 복사했습니다.')})}><Link size={15}/>링크 복사</button>}
    {files && (single?<a href={'/api/files/'+single.id} download={single.name}><Download size={15}/>다운로드</a>:<button disabled={busy} onClick={()=>void run(download)}><Download size={15}/>ZIP 다운로드</button>)}
    {files && writable && sameRoot && <button disabled={busy} aria-expanded={!!places} onClick={()=>void run(destinations)}><FolderInput size={15}/>이동</button>}
    {files && reprocess && <button disabled={busy || items.length>30} onClick={()=>void run(()=>reprocess(items.map(i=>i.id)))}><RefreshCw size={15}/>문서 정보·키워드 재추출</button>}
    {places && <form onSubmit={e=>{e.preventDefault();void run(move)}}>
      <select aria-label="대상 폴더" value={target} onChange={e=>setTarget(e.target.value)}><option value="">대상 폴더 선택</option>{places.map(p=><option key={p.id} value={p.id}>{p.path.join(' / ')}</option>)}</select>
      <button disabled={!target || busy}>여기로 이동</button>
    </form>}
  </div>;
}
