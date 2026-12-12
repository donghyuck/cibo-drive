import {useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import { LoadingStatus } from './loading-status';
import {ContentEdges,ScrollEdges} from './content-edges';
import {prepareDocx} from './docx-package';
import {docxText} from './docx-text';

const limit=100_000;
export function DocxReader({blob,controlsTarget,night,close}:{blob:Blob;controlsTarget:HTMLElement|null;night:boolean;close:()=>void}){
  const [formatted,setFormatted]=useState<Blob>();
  const [plain,setPlain]=useState(false);
  const [text,setText]=useState('');
  const [textLoaded,setTextLoaded]=useState(false);
  const [error,setError]=useState('');
  const [textError,setTextError]=useState('');
  const [ready,setReady]=useState(false);
  const [zoom,setZoom]=useState<number|null>(null);
  const [page,setPage]=useState({current:1,total:1});
  const [scale,setScale]=useState(1);
  const [edges,setEdges]=useState({first:true,last:true});
  const port=useRef<MessagePort|null>(null);
  const viewport=useRef<HTMLDivElement>(null);
  const onEscape=useRef(close);
  useEffect(()=>{onEscape.current=close},[close]);

  useEffect(()=>{
    const controller=new AbortController();
    prepareDocx(blob,controller.signal).then(value=>{
      if(!controller.signal.aborted)setFormatted(value);
    }).catch(e=>{
      if(!controller.signal.aborted){setError((e as Error).message);setPlain(true)}
    });
    return ()=>{controller.abort();port.current?.close()};
  },[blob]);
  useEffect(()=>{
    if(!plain || textLoaded)return;
    const controller=new AbortController();
    docxText(blob,controller.signal).then(value=>{
      if(!controller.signal.aborted){setText(value.slice(0,limit+1));setTextLoaded(true)}
    }).catch(()=>{
      if(!controller.signal.aborted)setTextError('본문을 읽을 수 없습니다. 원본을 다운로드해 확인하세요.');
    });
    return ()=>controller.abort();
  },[blob,plain,textLoaded]);
  useEffect(()=>{
    if(!formatted || ready || error)return;
    const timer=setTimeout(()=>{setError('문서 서식을 여는 시간이 길어 본문을 표시합니다.');setPlain(true)},30000);
    return ()=>clearTimeout(timer);
  },[formatted,ready,error]);
  useEffect(()=>{
    if(ready)port.current?.postMessage({zoom,night});
  },[ready,zoom,night,plain]);

  function start(frame:HTMLIFrameElement){
    if(!formatted || !frame.contentWindow || port.current)return;
    const channel=new MessageChannel();
    port.current=channel.port1;
    channel.port1.onmessage=({data})=>{
      if(data.type==='page')setPage({current:data.current,total:data.total});
      if(data.type==='ready')setReady(true);
      if(data.type==='scale' && Number.isFinite(data.scale))setScale(data.scale);
      if(data.type==='edges')setEdges({first:data.first,last:data.last});
      if(data.type==='escape')onEscape.current();
      if(data.type==='error'){setError('이 파일의 서식을 읽을 수 없어 본문을 표시합니다.');setPlain(true)}
    };
    frame.contentWindow.postMessage({type:'render-docx',blob:formatted},'*',[channel.port2]);
  }
  return <>
    {controlsTarget && createPortal(<div className="docx-tools">
      <div className="segmented-control" role="group" aria-label="DOCX 보기 방식">
        <button type="button" aria-pressed={!plain} disabled={!!error} onClick={()=>setPlain(false)}>문서 서식</button>
        <button type="button" aria-pressed={plain} onClick={()=>setPlain(true)}>본문만</button>
      </div>
      {!plain && <div role="group" aria-label="문서 페이지"><button aria-label="이전 쪽" disabled={!ready || page.current<=1} onClick={()=>port.current?.postMessage({type:'page',delta:-1})}>‹</button><output>{page.current} / {page.total}쪽</output><button aria-label="다음 쪽" disabled={!ready || page.current>=page.total} onClick={()=>port.current?.postMessage({type:'page',delta:1})}>›</button></div>}
      {!plain && <div role="group" aria-label="문서 배율">
        <button type="button" title="축소" aria-label="DOCX 축소" disabled={!ready || scale<=.25} onClick={()=>setZoom(Math.max(.25,scale-.1))}>−</button>
        <output>{Math.round(scale*100)}%</output>
        <button type="button" title="확대" aria-label="DOCX 확대" disabled={!ready || scale>=2} onClick={()=>setZoom(Math.min(2,scale+.1))}>＋</button>
        <button type="button" disabled={!ready} onClick={()=>setZoom(null)}>폭 맞춤</button>
      </div>}
    </div>,controlsTarget)}
    {!plain && ready && !(edges.first && edges.last) && <ContentEdges {...edges} turn={delta=>port.current?.postMessage({type:'turn',delta})}/>}
    {!error && formatted && <iframe className="docx-frame" hidden={plain || !ready} sandbox="allow-scripts"
      title="DOCX 문서 서식" src="/docx-reader/reader.html" onLoad={e=>start(e.currentTarget)}/>}
    {!plain && !ready && <LoadingStatus preview>문서 서식을 불러오는 중…</LoadingStatus>}
    {plain && <>
      {error && <p role="status">{error}</p>}
      {textError ? <p role="alert">{textError}</p> : !textLoaded ? <LoadingStatus preview>본문을 읽는 중…</LoadingStatus> : <>
        <ScrollEdges viewport={viewport}/><div className="text-scroll" ref={viewport}><article className="preview-paper">
          {text.trim()?<pre>{text.slice(0,limit)}</pre>:<p>표시할 본문이 없습니다.</p>}
          {text.length>limit && <p>처음 100,000자만 표시합니다. 전체 내용은 원본을 다운로드해 확인하세요.</p>}
        </article></div>
      </>}
    </>}
  </>;
}
