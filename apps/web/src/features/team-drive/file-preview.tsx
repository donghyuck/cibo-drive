import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { PreviewCloseButton } from '../workspace/preview-close-button';
import { LoadingStatus } from '../workspace/loading-status';
import {ScrollEdges} from '../reader/content-edges';
import { DocumentCatalog } from '../workspace/catalog-fields';
import { FileInformation } from './file-information';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Moon, Sun, ArrowDownToLine, Ellipsis, ExternalLink, FileText, FolderOpen, X, Info, Maximize2, Minimize2 } from 'lucide-react';
import type { EvidenceHit } from '../search/evidence-search';
import { FileVersions } from './file-versions';
import { DocumentSources, sourceLocation } from '../reader/document-sources';
import { EpubReader } from '../reader/epub-reader';
import dynamic from 'next/dynamic';
import { api } from '../../shared/api/drive-api';
import { MarkdownReader } from '../reader/markdown-reader';

const PdfReader = dynamic(() => import('../reader/pdf-reader').then(mod=>mod.PdfReader),{ssr:false, loading:()=> <LoadingStatus preview><LocalizedUiText id="ui.preparing-preview"/></LoadingStatus>});
const PptxReader = dynamic(() => import('../reader/pptx-reader').then(mod=>mod.PptxReader),{ssr:false, loading:()=> <LoadingStatus preview><LocalizedUiText id="ui.preparing-preview"/></LoadingStatus>});
const DocxReader = dynamic(() => import('../reader/docx-reader').then(mod=>mod.DocxReader),{ssr:false, loading:()=> <LoadingStatus preview><LocalizedUiText id="ui.preparing-preview"/></LoadingStatus>});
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
  const {t:localizedUi}=useUiLocale();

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
    file.name.toLowerCase().endsWith('.xlsx') || source?.unit === 'paragraph' || (source?.unit === 'line' && !file.name.toLowerCase().endsWith('.md')),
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
            {source && !changedSource ? sourceLocation(source) : localizedUi("ui.preview")}
          </small>
          <h2 id="preview-title">{file.name}</h2>
        </div>
        {(ext==='pdf' || ext==='docx' || ext==='pptx') && <div className="pdf-header-tools" ref={setPdfTools}/>}
        <div className="preview-actions">
          <button type="button" className="reader-mode-trigger choice-trigger" popoverTarget={modeId} aria-label={localizedUi("ui.document-view")} title={localizedUi("ui.document-view")} onClick={e=>{
              const rect=e.currentTarget.getBoundingClientRect();const menu=modeMenu.current;
              if(menu){menu.style.left=Math.max(8,Math.min(innerWidth-180,rect.left))+'px';menu.style.right='auto';menu.style.top=(rect.bottom+4)+'px'}
            }}>
            <Ellipsis size={18} aria-hidden/>
          </button>
      <div ref={modeMenu} id={modeId} popover="auto" onClick={event=>{if((event.target as Element).closest('button'))modeMenu.current?.hidePopover()}} className="preview-modes reader-mode-menu choice-menu choice-options" aria-label={localizedUi("ui.document-view")}>
        <button
          aria-pressed={!catalog && !versions && !sources}
          onClick={() => {
            if (preview?.kind === 'error') reopenOriginal();
            else { setCatalog(false); setVersions(false); setSources(false); }
          }}
        >
          {ext==='pptx'?localizedUi("ui.view-slides"):localizedUi("ui.view-original-2")}
        </button>
        {ext !== 'epub' && (
          <button
            aria-pressed={!catalog && !versions && sources}
            onClick={() => {
              setCatalog(false);
              setVersions(false);
              setSources(true);
            }}
          ><LocalizedUiText id="ui.text-and-sources"/></button>
        )}
        <button
          aria-pressed={!catalog && versions}
          onClick={() => {
            setCatalog(false);
            setVersions(true);
          }}
        ><LocalizedUiText id="ui.version-history"/></button>
        <button aria-pressed={catalog} onClick={() => setCatalog(true)}><LocalizedUiText id="ui.classification-and-summary"/></button>
      </div>
          <div className="reader-outline-host" ref={setOutlineTarget} />
          {!catalog && !versions && !sources && preview && ['pdf','markdown','text','docx'].includes(preview.kind) && <div className="preview-reading-prefs">
            <button type="button" aria-label={localizedUi("ui.dark-background")} title={localizedUi("ui.switch-reading-background")} aria-pressed={night} onClick={()=>setNight(!night)}>{night?<Sun size={17}/>:<Moon size={17}/>}</button>
            {preview.kind!=='pdf' && preview.kind!=='docx' && <><button title={localizedUi("ui.smaller-text")} aria-label={localizedUi("ui.smaller-text")} disabled={fontSize<=14} onClick={()=>setFontSize(fontSize-2)}><LocalizedUiText id="ui.a"/></button><button title={localizedUi("ui.larger-text")} aria-label={localizedUi("ui.larger-text")} disabled={fontSize>=28} onClick={()=>setFontSize(fontSize+2)}><LocalizedUiText id="ui.a-3"/></button></>}
          </div>}
          <div className="reader-info-action">
            <button ref={infoButton} type="button" className="icon" aria-label={localizedUi("ui.file-information")} title={localizedUi("ui.file-information")}
              aria-expanded={showInfo} aria-controls="reader-file-info" onClick={()=>setShowInfo(!showInfo)}><Info /></button>

          </div>
          {onOpenFolder && <button type="button" aria-label={localizedUi("ui.view-in-folder")} title={localizedUi("ui.view-in-folder")} onClick={onOpenFolder}>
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
              aria-label={localizedUi("ui.dedicated-reader")} title={localizedUi("ui.open-in-reader")} target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={17} aria-hidden/>
            </a>
          )}
          <a href={src} download aria-label={localizedUi("ui.download-original")} title={localizedUi("ui.download-original")}>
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
          aria-label={returnToSearch?localizedUi("ui.back-to-search"):localizedUi("ui.back-to-list")}
          title={returnToSearch?localizedUi("ui.back-to-search"):localizedUi("ui.back-to-list")} />
        </div>
      </header>
      {(file.replaced || changedSource) && (
        <p role="status"><LocalizedUiText id="ui.the-file-was-replaced-so-the"/></p>
      )}
      {preview?.kind === 'error' && <div className="original-load-error" role="alert">
        <span>{preview.message}{ext !== 'epub' && localizedUi("ui.verify-evidence-in-text-and-sources-2")}</span>
        <button type="button" onClick={reopenOriginal}><LocalizedUiText id="ui.reopen-original"/></button>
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
          <LoadingStatus preview><LocalizedUiText id="ui.loading-file"/></LoadingStatus>
        ) : preview.kind === 'download' ? (
          <div className="original-load-error"><p><LocalizedUiText id="ui.preview-is-unavailable-for-this-file"/></p><a href={src} download><LocalizedUiText id="ui.download-original"/></a></div>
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
          <LoadingStatus preview><LocalizedUiText id="ui.checking-source-location"/></LoadingStatus>
        ) : preview.kind === 'pdf' ? (
          <PdfReader controlsTarget={pdfTools} previewSize onOpenError={originalFailed} url={url} outlineTarget={outlineTarget}
            source={pdfCitation}
            bookmark={`cibo.workspace.pdf.${accountId}.${file.id}`} />
        ) : preview.kind === 'markdown' ? (
          <MarkdownReader compactSearch onOpenError={originalFailed} url={url} outlineTarget={outlineTarget} source={citation ?? undefined} bookmark={`cibo.workspace.md.${accountId}.${file.id}`} />
        ) : (
          <><ScrollEdges viewport={textViewport}/><div className="text-scroll" ref={textViewport}><article className="preview-paper">
            {preview.kind === 'text' && (preview.text.trim() ? <pre>{preview.text}</pre> : <p><LocalizedUiText id="ui.no-text-to-display"/></p>)}
            {preview.kind === 'text' && preview.truncated && (
              <p><LocalizedUiText id="ui.showing-the-first-100-000-characters"/></p>
            )}
          </article></div></>
        )}
      </div>
      {showInfo && <div id="reader-file-info" tabIndex={0} role="region" aria-label={localizedUi("ui.file-information-panel")} className="preview-details-rail">{detailsPane?.content ??
        <aside aria-label={localizedUi("ui.file-information")} className="reader-metadata"><header><h3>{file.name}</h3><button aria-label={localizedUi("ui.close-file-information")} onClick={()=>setShowInfo(false)}><X size={16}/></button></header>
          <FileInformation file={file}/><DocumentCatalog fileId={file.id} canClassify={false} compact/></aside>}</div>}
      </div>
    </dialog>
  );
}
