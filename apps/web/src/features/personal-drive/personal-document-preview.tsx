import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { PreviewCloseButton } from '../workspace/preview-close-button';
import dynamic from 'next/dynamic';
import {useEffect,useRef,useState,type ReactNode} from 'react';
import { LoadingStatus } from '../workspace/loading-status';
import {apiResponse} from '../../shared/api/drive-api';
import {ExternalLink,Info} from 'lucide-react';

const DocxReader=dynamic(()=>import('../reader/docx-reader').then(m=>m.DocxReader),{ssr:false, loading:()=> <LoadingStatus preview><LocalizedUiText id="ui.preparing-preview"/></LoadingStatus>});

export function PersonalDocumentPreview({name,type,url,original,media,information,toggleInfo,close}:{name:string;type:'docx'|'pdf'|'image'|'text';url:string;original:string;media:ReactNode;information?:ReactNode;toggleInfo:()=>void;close:()=>void}){
  const {t:localizedUi}=useUiLocale();

  const originalLabel=original.startsWith('/api/personal-drives/mybox/')?'MYBOX 파일 다운로드':'OneDrive에서 원문 열기';
  const panel=useRef<HTMLDialogElement>(null);
  const [tools,setTools]=useState<HTMLDivElement|null>(null);
  const [text,setText]=useState<string>();
  const [blob,setBlob]=useState<Blob>();
  const [error,setError]=useState('');
  useEffect(()=>{const el=panel.current!;el.showModal();return ()=>el.close()},[]);
  useEffect(()=>{
    if(type!=='docx'&&type!=='text')return;
    const abort=new AbortController();
    apiResponse(url.slice('/api/'.length),{signal:abort.signal}).then(r=>r.blob()).then(async b=>{
      if(type==='text'){
        const content=await b.text();
        if(!abort.signal.aborted)setText(content);
      }else if(!abort.signal.aborted)setBlob(b);
    }).catch(e=>{if(!abort.signal.aborted)setError(e.message)});
    return ()=>abort.abort();
  },[type,url]);
  return <dialog ref={panel} className="preview workspace-reader expanded personal-document-reader" aria-label={name+localizedUi("ui.preview-2")} onCancel={e=>{e.preventDefault();close()}}>
    <header><div className="preview-filename"><h2>{name}</h2></div><div className="pdf-header-tools" ref={setTools}/>
      <div className="preview-actions"><button aria-label={localizedUi("ui.file-information")} aria-expanded={!!information} onClick={toggleInfo}><Info size={17}/></button><a href={original} target="_blank" rel="noreferrer" aria-label={originalLabel} title={originalLabel}><ExternalLink size={17}/></a>
        <PreviewCloseButton aria-label={localizedUi("ui.close-preview")} title={localizedUi("ui.close-preview")} onClick={close}/></div></header>
    <div className="preview-split"><div className="preview-body">
      {error?<p role="alert"><UiMessage text={error}/></p>:type==='text'?(text===undefined?<LoadingStatus preview><LocalizedUiText id="ui.loading-file"/></LoadingStatus>:<pre style={{margin:0,padding:24,whiteSpace:'pre-wrap',overflowWrap:'anywhere',overflow:'auto',width:'100%',height:'100%'}}>{text}</pre>):type==='docx'?(blob?<DocxReader blob={blob} controlsTarget={tools} night={false} close={close}/>:<LoadingStatus preview><LocalizedUiText id="ui.loading-document"/></LoadingStatus>):
        media}
    </div>{information && <div className="preview-details-rail">{information}</div>}</div>
  </dialog>;
}
