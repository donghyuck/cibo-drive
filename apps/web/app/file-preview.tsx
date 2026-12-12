import { PreviewCloseButton } from './preview-close-button';
import { LoadingStatus } from './loading-status';
import {ScrollEdges} from './content-edges';
import { DocumentCatalog } from './catalog-fields';
import { FileInformation } from './file-information';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Moon, Sun, ArrowDownToLine, Ellipsis, ExternalLink, FileText, FolderOpen, X, Info, Maximize2, Minimize2 } from 'lucide-react';
import type { EvidenceHit } from './evidence-search';
import { FileVersions } from './file-versions';
import { DocumentSources, sourceLocation } from './document-sources';
import { EpubReader } from './epub-reader';
import dynamic from 'next/dynamic';
import { api } from './drive-api';
import { MarkdownReader } from './markdown-reader';

const PdfReader = dynamic(() => import('./pdf-reader').then(mod=>mod.PdfReader),{ssr:false, loading:()=> <LoadingStatus preview>미리보기를 준비하는 중…</LoadingStatus>});
const PptxReader = dynamic(() => import('./pptx-reader').then(mod=>mod.PptxReader),{ssr:false, loading:()=> <LoadingStatus preview>미리보기를 준비하는 중…</LoadingStatus>});
const DocxReader = dynamic(() => import('./docx-reader').then(mod=>mod.DocxReader),{ssr:false, loading:()=> <LoadingStatus preview>미리보기를 준비하는 중…</LoadingStatus>});
type Preview =
  | { kind: 'docx'; blob: Blob }
  | { kind: 'pptx'; blob: Blob }
  | { kind: 'epub' }
  | { kind: 'pdf' }
  | { kind: 'markdown' }
  | { kind: 'download' }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'error'; message: string };
const limit = 100_000;

export function FilePreview({
  file,
  source,
  accountId,
  returnToSearch = false,
  detailsPane,
  writable,
  canClassify = false,
  onClassified = () => {},
  onRestored,
  onOpenFolder,
  close,
}: {
  source?: EvidenceHit;
  file: { id: string; name: string; replaced?: boolean };
  accountId: string;
  returnToSearch?: boolean;
  detailsPane?:{open:boolean;toggle:(open:boolean)=>void;content?:ReactNode};
  writable: boolean;
  canClassify?: boolean;
  onClassified?: () => void;
  onRestored: (revision: number) => void;
  onOpenFolder?: () => void;
  close: () => void;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const modeMenu = useRef<HTMLDivElement>(null);
  const modeId = useId();
  useEffect(()=>{const node=panel.current!;node.showModal();return ()=>node.close()},[]);
  const [pdfTools,setPdfTools]=useState<HTMLDivElement|null>(null);
  const [outlineTarget,setOutlineTarget]=useState<HTMLDivElement|null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const [localInfo,setLocalInfo] = useState(false);
  const showInfo=detailsPane?.open ?? localInfo;
  const setShowInfo=detailsPane?.toggle ?? setLocalInfo;
  const [citation,setCitation] = useState<(EvidenceHit & {fullText:string}) | null>();
  const [changedSource,setChangedSource] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [versions, setVersions] = useState(false);
  const [catalog, setCatalog] = useState(false);
  const textViewport=useRef<HTMLDivElement>(null);
  const [night,setNight]=useState(false);
  const [fontSize,setFontSize]=useState(18);
  const [expanded, setExpanded] = useState(false);
  const [sources, setSources] = useState(
    source?.unit === 'paragraph' || (source?.unit === 'line' && !file.name.toLowerCase().endsWith('.md')),
  );
  const [pdfPage, setPdfPage] = useState<number | null>(
    source?.unit === 'page' ? source.start : null,
  );
  const pdfCitation = useMemo(() => citation ?? (pdfPage ? {start:pdfPage,unit:'page',segment:0,offset:0,text:'',fullText:''} : undefined),[citation,pdfPage]);
  const resizeLabel = expanded ? '기본 크기로 복원' : '전체 화면으로 확대';
  const src = '/api/files/' + encodeURIComponent(file.id);
  const url = src + (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true' ? '/preview.md' : '/preview');
  const dot=file.name.lastIndexOf('.');
  const ext=dot>0?file.name.slice(dot+1).toLowerCase():undefined;
  const originalFailed = useCallback((message: string) => {
    setPreview({kind:'error',message});
    if(ext !== 'epub') setSources(true);
  }, [ext]);
  function reopenOriginal() {
    setPreview(null);
    setCatalog(false);
    setVersions(false);
    setSources(false);
    setAttempt(value=>value+1);
  }
  useEffect(() => { back.current?.focus({preventScroll:true}); }, []);
  useEffect(() => {
    if (!source || (ext !== 'pdf' && ext !== 'md')) return;
    const controller = new AbortController();
    void api('files/'+encodeURIComponent(file.id)+'/text?offset='+source.segment,{signal:controller.signal})
      .then(data=>{
        if (controller.signal.aborted) return;
        const text = data.segments[0]?.text;
        if (typeof text !== 'string' || (source.revision!==undefined && data.revision!==source.revision)) {
          setCitation(null);
          setChangedSource(true);
        } else setCitation({...source,fullText:text});
      })
      .catch(()=> {
        if (!controller.signal.aborted) { setCitation(null); setSources(true); }
      });
    return () => controller.abort();
  },[file.id,ext,source]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if (ext === 'epub') {
        setPreview({ kind: 'epub' });
        return;
      }
      if (ext === 'md') { setPreview({kind:'markdown'}); return; }
      if(!ext||!['pdf','txt','docx','pptx'].includes(ext)){setPreview({kind:'download'});return}
      const pdf = ext === 'pdf';
      const response = await fetch(url, {
        method: pdf ? 'HEAD' : 'GET',
        signal,
        cache: 'no-store',
      });
      if (!response.ok)
        throw new Error(
          response.status === 403 || response.status === 401
            ? '파일을 볼 권한이 없습니다.'
            : response.status === 503
              ? '다른 미리보기를 닫고 잠시 후 다시 열어주세요.'
              : response.status === 502
                ? decodeURIComponent(response.headers.get('X-Cibo-Storage-Error') ?? '이 파일의 저장소에서 원본을 읽을 수 없습니다.')
                : '미리보기를 불러올 수 없습니다.',
        );
      if (pdf) {
        if (!signal.aborted) setPreview({ kind: 'pdf' });
        return;
      }
      if(ext==='docx' || ext==='pptx'){
        const blob=await response.blob();
        if(!signal.aborted)setPreview({kind:ext,blob});
        return;
      }
      const text=await response.text();
      if (!signal.aborted)
        setPreview({
          kind: 'text',
          text: text.slice(0, limit),
          truncated: text.length > limit,
        });
    }
    void load().catch((error) => {
      if (!signal.aborted) originalFailed(error instanceof Error ? error.message : '파일을 읽을 수 없습니다.');
    });
    return () => controller.abort();
  }, [ext, url, attempt, originalFailed]);
  return (
    <dialog data-night={night || undefined} data-pdf={ext==='pdf' || undefined} className={expanded ? 'preview workspace-reader expanded' : 'preview workspace-reader'}
      onCancel={event=>{event.preventDefault();close()}}
      ref={panel} aria-labelledby="preview-title"
      onKeyDown={event=>{
        if (event.key !== 'Escape' || event.defaultPrevented || panel.current?.querySelector(':popover-open')) return;
        event.preventDefault();
        if (expanded) setExpanded(false);
        else close();
      }}>
      <header>
        <div className="preview-filename">
          {ext==='pdf' && <FileText className="preview-pdf-icon" size={18} aria-hidden/>}
          <small>
            {ext?.toUpperCase()} ·{' '}
            {source && !changedSource ? sourceLocation(source) : '미리보기'}
          </small>
          <h2 id="preview-title">{file.name}</h2>
        </div>
        {(ext==='pdf' || ext==='docx' || ext==='pptx') && <div className="pdf-header-tools" ref={setPdfTools}/>}
        <div className="preview-actions">
          <button type="button" className="reader-mode-trigger choice-trigger" popoverTarget={modeId} aria-label="문서 보기 방식" title="문서 보기 방식" onClick={e=>{
              const rect=e.currentTarget.getBoundingClientRect();const menu=modeMenu.current;
              if(menu){menu.style.left=Math.max(8,Math.min(innerWidth-180,rect.left))+'px';menu.style.right='auto';menu.style.top=(rect.bottom+4)+'px'}
            }}>
            <Ellipsis size={18} aria-hidden/>
          </button>
      <div ref={modeMenu} id={modeId} popover="auto" onClick={event=>{if((event.target as Element).closest('button'))modeMenu.current?.hidePopover()}} className="preview-modes reader-mode-menu choice-menu choice-options" aria-label="문서 보기 방식">
        <button
          aria-pressed={!catalog && !versions && !sources}
          onClick={() => {
            if (preview?.kind === 'error') reopenOriginal();
            else { setCatalog(false); setVersions(false); setSources(false); }
          }}
        >
          {ext==='pptx'?'슬라이드 보기':'원본 보기'}
        </button>
        {ext !== 'epub' && (
          <button
            aria-pressed={!catalog && !versions && sources}
            onClick={() => {
              setCatalog(false);
              setVersions(false);
              setSources(true);
            }}
          >
            본문·출처
          </button>
        )}
        <button
          aria-pressed={!catalog && versions}
          onClick={() => {
            setCatalog(false);
            setVersions(true);
          }}
        >
          버전 기록
        </button>
        <button aria-pressed={catalog} onClick={() => setCatalog(true)}>
          자료 분류·요약
        </button>
      </div>
          <div className="reader-outline-host" ref={setOutlineTarget} />
          {!catalog && !versions && !sources && preview && ['pdf','markdown','text','docx'].includes(preview.kind) && <div className="preview-reading-prefs">
            <button type="button" aria-label="어두운 배경" title="읽기 배경 전환" aria-pressed={night} onClick={()=>setNight(!night)}>{night?<Sun size={17}/>:<Moon size={17}/>}</button>
            {preview.kind!=='pdf' && preview.kind!=='docx' && <><button title="글자 작게" aria-label="글자 작게" disabled={fontSize<=14} onClick={()=>setFontSize(fontSize-2)}>가−</button><button title="글자 크게" aria-label="글자 크게" disabled={fontSize>=28} onClick={()=>setFontSize(fontSize+2)}>가+</button></>}
          </div>}
          <div className="reader-info-action">
            <button ref={infoButton} type="button" className="icon" aria-label="파일 정보" title="파일 정보"
              aria-expanded={showInfo} aria-controls="reader-file-info" onClick={()=>setShowInfo(!showInfo)}><Info /></button>

          </div>
          {onOpenFolder && <button type="button" aria-label="폴더에서 보기" title="폴더에서 보기" onClick={onOpenFolder}>
            <FolderOpen size={17} aria-hidden="true"/>
          </button>}
          {ext && ['pdf', 'epub', 'md'].includes(ext) && (
            <a
              href={
                '/?' +
                new URLSearchParams({
                  read: '1',
                  file: file.id,
                  ...(source
                    ? {
                        segment: String(source.segment),
                        offset: String(source.offset),
                        length: String(Array.from(source.text).length),
                        revision: String(source.revision ?? 0),
                      }
                    : {}),
                })
              }
              aria-label="전용 뷰어" title="전용 뷰어 열기" target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={17} aria-hidden/>
            </a>
          )}
          <a href={src} download aria-label="원본 다운로드" title="원본 다운로드">
            <ArrowDownToLine size={17} />

          </a>
          {ext!=='pdf' && <button
            className="icon"
            type="button"
            aria-label={resizeLabel}
            title={resizeLabel}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </button>}
        <PreviewCloseButton ref={back} onClick={close}
          aria-label={returnToSearch?'검색으로 돌아가기':'목록으로 돌아가기'}
          title={returnToSearch?'검색으로 돌아가기':'목록으로 돌아가기'} />
        </div>
      </header>
      {(file.replaced || changedSource) && (
        <p role="status">
          파일 내용이 교체되어 최신 원본을 열었습니다. 새 근거 위치는 다시
          검색하세요.
        </p>
      )}
      {preview?.kind === 'error' && <div className="original-load-error" role="alert">
        <span>{preview.message}{ext !== 'epub' && ' 본문·출처에서 근거를 확인할 수 있습니다.'}</span>
        <button type="button" onClick={reopenOriginal}>원문 다시 열기</button>
      </div>}
      <div className="preview-split"><div className="preview-body" style={{"--preview-font-size":fontSize+"px"} as React.CSSProperties} key={String(sources)}>
        {catalog ? (
          <DocumentCatalog
            fileId={file.id}
            canClassify={canClassify}
            onSaved={onClassified}
          />
        ) : versions ? (
          <FileVersions
            fileId={file.id}
            writable={writable}
            onRestored={onRestored}
          />
        ) : sources ? (
          <DocumentSources slides={ext==='pptx'}
            source={source}
            fileId={file.id}
            writable={writable}
            openPage={(n) => {
              setCitation(null);
              setPdfPage(n);
              setSources(false);
            }}
          />
        ) : !preview ? (
          <LoadingStatus preview>파일을 불러오는 중…</LoadingStatus>
        ) : preview.kind === 'download' ? (
          <div className="original-load-error"><p>미리보기를 지원하지 않는 파일입니다.</p><a href={src} download>원본 다운로드</a></div>
        ) : preview.kind === 'error' ? (
          null
        ) : preview.kind === 'pptx' ? (
          <PptxReader blob={preview.blob} initialPage={source?.start} controlsTarget={pdfTools}
            close={close} showText={()=>setSources(true)}/>
        ) : preview.kind === 'docx' ? (
          <DocxReader blob={preview.blob} controlsTarget={pdfTools} night={night} close={close}/>
        ) : preview.kind === 'epub' ? (
          <EpubReader
            singlePage
            initialSource={source}
            outlineTarget={outlineTarget}
            fileId={file.id}
            writable={writable}
          />
        ) : ((preview.kind === 'pdf' || preview.kind === 'markdown') && source && citation === undefined) ? (
          <LoadingStatus preview>원문 위치를 확인하는 중…</LoadingStatus>
        ) : preview.kind === 'pdf' ? (
          <PdfReader controlsTarget={pdfTools} previewSize onOpenError={originalFailed} url={url} outlineTarget={outlineTarget}
            source={pdfCitation}
            bookmark={`cibo.workspace.pdf.${accountId}.${file.id}`} />
        ) : preview.kind === 'markdown' ? (
          <MarkdownReader compactSearch onOpenError={originalFailed} url={url} outlineTarget={outlineTarget} source={citation ?? undefined} bookmark={`cibo.workspace.md.${accountId}.${file.id}`} />
        ) : (
          <><ScrollEdges viewport={textViewport}/><div className="text-scroll" ref={textViewport}><article className="preview-paper">
            {preview.kind === 'text' && (preview.text.trim() ? <pre>{preview.text}</pre> : <p>표시할 본문이 없습니다.</p>)}
            {preview.kind === 'text' && preview.truncated && (
              <p>
                처음 100,000자만 표시합니다. 전체 내용은 원본을 다운로드해
                확인하세요.
              </p>
            )}
          </article></div></>
        )}
      </div>
      {showInfo && <div id="reader-file-info" tabIndex={0} role="region" aria-label="파일 정보 패널" className="preview-details-rail">{detailsPane?.content ??
        <aside aria-label="파일 정보" className="reader-metadata"><header><h3>{file.name}</h3><button aria-label="파일 정보 닫기" onClick={()=>setShowInfo(false)}><X size={16}/></button></header>
          <FileInformation file={file}/><DocumentCatalog fileId={file.id} canClassify={false} compact/></aside>}</div>}
      </div>
    </dialog>
  );
}
