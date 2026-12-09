import dynamic from 'next/dynamic';
import {useEffect,useRef,useState} from 'react';
import {ContentSkeleton} from './content-skeleton';
import {apiResponse} from './drive-api';
import {X,ExternalLink} from 'lucide-react';

const DocxReader=dynamic(()=>import('./docx-reader').then(m=>m.DocxReader),{ssr:false});

export function PersonalDocumentPreview({name,type,url,original,close}:{name:string;type:'docx'|'pdf'|'image';url:string;original:string;close:()=>void}){
  const panel=useRef<HTMLDialogElement>(null);
  const [tools,setTools]=useState<HTMLDivElement|null>(null);
  const [blob,setBlob]=useState<Blob>();
  const [error,setError]=useState('');
  useEffect(()=>{const el=panel.current!;el.showModal();return ()=>el.close()},[]);
  useEffect(()=>{
    if(type!=='docx')return;
    const abort=new AbortController();
    apiResponse(url.slice('/api/'.length),{signal:abort.signal}).then(r=>r.blob()).then(b=>{
      if(!abort.signal.aborted)setBlob(b);
    }).catch(e=>{if(!abort.signal.aborted)setError(e.message)});
    return ()=>abort.abort();
  },[type,url]);
  return <dialog ref={panel} className="preview workspace-reader expanded personal-document-reader" aria-label={name+' 미리보기'} onCancel={e=>{e.preventDefault();close()}}>
    <header><div className="preview-filename"><h2>{name}</h2></div><div className="pdf-header-tools" ref={setTools}/>
      <div className="preview-actions"><a href={original} target="_blank" rel="noreferrer" aria-label="OneDrive에서 원문 열기" title="OneDrive에서 원문 열기"><ExternalLink size={17}/></a>
        <button aria-label="미리보기 닫기" onClick={close}><X size={17}/></button></div></header>
    <div className="preview-split"><div className="preview-body">
      {error?<p role="alert">{error}</p>:type==='docx'?(blob?<DocxReader blob={blob} controlsTarget={tools} night={false} close={close}/>:<ContentSkeleton layout="article" label="문서를 불러오는 중…"/>):
        type==='pdf'?<iframe title="PDF 미리보기" src={url}/>:<img alt={name} src={url} onError={()=>setError('이미지를 열 수 없습니다. OneDrive에서 원문을 확인하세요.')}/>}
    </div></div>
  </dialog>;
}
