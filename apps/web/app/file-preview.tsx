import { LoadingStatus } from './loading-status';
import { DocumentCatalog } from './catalog-fields';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowLeft, Info, Maximize2, Minimize2 } from 'lucide-react';
import type { EvidenceHit } from './evidence-search';
import { FileVersions } from './file-versions';
import { DocumentSources, sourceLocation } from './document-sources';
import { EpubReader } from './epub-reader';
import dynamic from 'next/dynamic';
import { api } from './drive-api';
import { fileSize } from './file-table';
import { indexLabels } from './index-operations';
import { MarkdownReader } from './markdown-reader';

const PdfReader = dynamic(() => import('./pdf-reader').then(mod=>mod.PdfReader),{ssr:false});
type Preview =
  | { kind: 'epub' }
  | { kind: 'pdf' }
  | { kind: 'markdown' }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'error'; message: string };
const limit = 100_000;

export function FilePreview({
  file,
  source,
  accountId,
  returnToSearch = false,
  writable,
  canClassify = false,
  onClassified = () => {},
  onRestored,
  close,
}: {
  source?: EvidenceHit;
  file: { id: string; name: string; replaced?: boolean; showInfo?: boolean };
  accountId: string;
  returnToSearch?: boolean;
  writable: boolean;
  canClassify?: boolean;
  onClassified?: () => void;
  onRestored: (revision: number) => void;
  close: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const [outlineTarget,setOutlineTarget]=useState<HTMLDivElement|null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const infoArea = useRef<HTMLDivElement>(null);
  const [showInfo,setShowInfo] = useState(!!file.showInfo);
  const [infoError,setInfoError] = useState('');
  const [info,setInfo] = useState<{size:number;registered_at:string;location:string[];knowledge_state:keyof typeof indexLabels}>();
  const [citation,setCitation] = useState<(EvidenceHit & {fullText:string}) | null>();
  const [changedSource,setChangedSource] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [versions, setVersions] = useState(false);
  const [catalog, setCatalog] = useState(false);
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
  const url = src + '/preview';
  const ext = file.name.split('.').pop()?.toLowerCase();
  useEffect(() => { (file.showInfo ? infoButton.current : back.current)?.focus({preventScroll:true}); }, [file.showInfo]);
  useEffect(() => {
    if (!showInfo || info || infoError) return;
    const controller = new AbortController();
    void api('files/'+encodeURIComponent(file.id)+'/info',{signal:controller.signal})
      .then(result=>{ if (!controller.signal.aborted) setInfo(result); })
      .catch(error=>{ if (!controller.signal.aborted) setInfoError(error.message); });
    return () => controller.abort();
  },[file.id,showInfo,info,infoError]);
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
    if (!showInfo) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !infoArea.current?.contains(event.target)) setShowInfo(false);
    }
    document.addEventListener('pointerdown',outside);
    return () => document.removeEventListener('pointerdown',outside);
  },[showInfo]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if (ext === 'epub') {
        setPreview({ kind: 'epub' });
        return;
      }
      if (ext === 'md') { setPreview({kind:'markdown'}); return; }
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
              : '미리보기를 불러올 수 없습니다.',
        );
      if (pdf) {
        if (!signal.aborted) setPreview({ kind: 'pdf' });
        return;
      }
      const text =
        ext === 'docx'
          ? await (
              await import('./docx-text')
            ).docxText(await response.blob(), signal)
          : await response.text();
      if (!signal.aborted)
        setPreview({
          kind: 'text',
          text: text.slice(0, limit),
          truncated: text.length > limit,
        });
    }
    void load().catch((error) => {
      if (!signal.aborted)
        setPreview({
          kind: 'error',
          message:
            error instanceof Error ? error.message : '파일을 읽을 수 없습니다.',
        });
    });
    return () => controller.abort();
  }, [ext, url]);
  return (
    <section className={expanded ? 'preview workspace-reader expanded' : 'preview workspace-reader'}
      ref={panel} aria-labelledby="preview-title"
      onKeyDown={event=>{
        if (event.key !== 'Escape' || event.defaultPrevented || panel.current?.querySelector(':popover-open')) return;
        event.preventDefault();
        if (showInfo) { setShowInfo(false); infoButton.current?.focus(); }
        else if (expanded) setExpanded(false);
        else close();
      }}>
      <header>
        <button ref={back} className="icon" onClick={close}
          aria-label={returnToSearch?'검색으로 돌아가기':'목록으로 돌아가기'}
          title={returnToSearch?'검색으로 돌아가기':'목록으로 돌아가기'}><ArrowLeft /></button>
        <div className="preview-filename">
          <small>
            {ext?.toUpperCase()} ·{' '}
            {source && !changedSource ? sourceLocation(source) : ext === 'docx' ? '본문 미리보기' : '미리보기'}
          </small>
          <h2 id="preview-title">{file.name}</h2>
        </div>
        <div className="preview-actions">
          <div className="reader-outline-host" ref={setOutlineTarget} />
          <div className="reader-info-action" ref={infoArea}>
            <button ref={infoButton} type="button" className="icon" aria-label="파일 정보" title="파일 정보"
              aria-expanded={showInfo} aria-controls="reader-file-info" onClick={()=>setShowInfo(value=>!value)}><Info /></button>
            <section className="reader-info-panel" id="reader-file-info" aria-label="파일 정보" hidden={!showInfo}>
              <h3>{file.name}</h3>
              {infoError ? <p role="alert">{infoError}</p> : !info ? <LoadingStatus>파일 정보를 불러오는 중…</LoadingStatus> :
                <dl><dt>파일 형식</dt><dd>{ext?.toUpperCase()}</dd>
                  <dt>위치</dt><dd>{info.location.join(' / ')}</dd>
                  <dt>크기</dt><dd>{fileSize(info.size)}</dd>
                  <dt>등록일</dt><dd>{new Date(info.registered_at).toLocaleDateString('ko-KR')}</dd>
                  <dt>지식화</dt><dd>{indexLabels[info.knowledge_state]}</dd></dl>}
            </section>
          </div>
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
              target="_blank"
              rel="noopener noreferrer"
            >
              전용 뷰어
            </a>
          )}
          <a href={src} download aria-label="원본 다운로드">
            <ArrowDownToLine size={17} />
            <span>다운로드</span>
          </a>
          <button
            className="icon"
            type="button"
            aria-label={resizeLabel}
            title={resizeLabel}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </button>
        </div>
      </header>
      {(file.replaced || changedSource) && (
        <p role="status">
          파일 내용이 교체되어 최신 원본을 열었습니다. 새 근거 위치는 다시
          검색하세요.
        </p>
      )}
      <div className="preview-modes" aria-label="문서 보기 방식">
        <button
          aria-pressed={!catalog && !versions && !sources}
          onClick={() => {
            setCatalog(false);
            setVersions(false);
            setSources(false);
          }}
        >
          원본 보기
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
      <div className="preview-body" key={String(sources)}>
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
          <DocumentSources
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
          <LoadingStatus>파일을 불러오는 중…</LoadingStatus>
        ) : preview.kind === 'error' ? (
          <p role="alert">{preview.message}</p>
        ) : preview.kind === 'epub' ? (
          <EpubReader
            singlePage
            initialSource={source}
            outlineTarget={outlineTarget}
            fileId={file.id}
            writable={writable}
          />
        ) : ((preview.kind === 'pdf' || preview.kind === 'markdown') && source && citation === undefined) ? (
          <LoadingStatus>원문 위치를 확인하는 중…</LoadingStatus>
        ) : preview.kind === 'pdf' ? (
          <PdfReader url={url} outlineTarget={outlineTarget}
            source={pdfCitation}
            bookmark={`cibo.workspace.pdf.${accountId}.${file.id}`} />
        ) : preview.kind === 'markdown' ? (
          <MarkdownReader url={url} outlineTarget={outlineTarget} source={citation ?? undefined} bookmark={`cibo.workspace.md.${accountId}.${file.id}`} />
        ) : (
          <article className="preview-paper">
            {preview.kind === 'text' && (preview.text.trim() ? <pre>{preview.text}</pre> : <p>표시할 본문이 없습니다.</p>)}
            {preview.kind === 'text' && preview.truncated && (
              <p>
                처음 100,000자만 표시합니다. 전체 내용은 원본을 다운로드해
                확인하세요.
              </p>
            )}
          </article>
        )}
      </div>
    </section>
  );
}
