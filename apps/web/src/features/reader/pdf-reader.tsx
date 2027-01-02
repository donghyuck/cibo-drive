import {SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import {createPortal} from 'react-dom';
import {ReaderSearchMenu} from './reader-search-menu';
import { LoadingStatus } from '../workspace/loading-status';
import {ContentEdges} from './content-edges';
import {ChevronUp,ChevronDown,MoveHorizontal,Search,CornerDownLeft} from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
  version,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist';
import { fold, uniqueQuoteRange } from './rendered-text-range';
import { CitedText, type Citation } from '../workspace/cited-text';
import { ReaderOutline } from './reader-outline';

const assets = '/pdfjs/' + version + '/';
GlobalWorkerOptions.workerSrc = assets + 'pdf.worker.min.mjs';
GlobalWorkerOptions.rendererSrc = assets + 'pdf.renderer.min.mjs';

type PdfCitation = Citation & { start: number; unit: string; fullText: string };
type Box = { left: number; top: number; width: number; height: number };
function locate(layer: HTMLElement, quote: string): Box[] {
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const nodes: Node[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const range = uniqueQuoteRange(nodes, quote);
  if (!range) return [];
  const base = layer.getBoundingClientRect();
  return Array.from(range.getClientRects())
    .filter(
      (rect) =>
        rect.width > 0 && rect.height > 0 && rect.width <= base.width + 1,
    )
    .map((rect) => ({
      left: rect.left - base.left,
      top: rect.top - base.top,
      width: rect.width,
      height: rect.height,
    }));
}

export function PdfReader({
  previewSize=false,
  controlsTarget,
  url,
  source,
  bookmark,
  outlineTarget,
  onOpenError,
}: {
  url: string;
  previewSize?:boolean;
  controlsTarget?:HTMLElement|null;
  source?: PdfCitation;
  bookmark: string;
  outlineTarget?: HTMLElement | null;
  onOpenError?: (message: string) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const citation = source?.unit === 'page' ? source : undefined;
  const [document, setDocument] = useState<PDFDocumentProxy>();
  type Outline = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];
  const [outline,setOutline]=useState<Array<Pick<Outline,'title'|'dest'> & {depth:number}>>([]);
  useEffect(() => {
    if (!document) return;
    let active=true;
    const result:Array<Pick<Outline,'title'|'dest'> & {depth:number}>=[];
    function collect(items: Outline[],depth=0) {
      if (depth>64) return;
      for (const item of items) {
        if (item.dest) result.push({title:item.title,dest:item.dest,depth});
        collect(item.items,depth+1);
      }
    }
    void document.getOutline().then(items=>{
      if (!active) return;
      if (items) collect(items);
      setOutline(result);
    }).catch(()=>{ if (active) setOutline([]); });
    return ()=>{active=false;};
  },[document]);
  const [page, setPage] = useState(1);
  const [input, setInput] = useState('1');
  const [fit, setFit] = useState(true);
  const [initialFit,setInitialFit]=useState(previewSize);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [size, setSize] = useState<{
    width: number;
    height: number;
    scale: number;
  }>();
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [painted, setPainted] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const findRun = useRef(0);
  const maxPage = document?.numPages ?? 1;

  useEffect(() => {
    let alive = true;
    const task = getDocument({
      url,
      cMapUrl: assets + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: assets + 'standard_fonts/',
      iccUrl: assets + 'iccs/',
      wasmUrl: assets + 'wasm/',
      enableXfa: false,
    });
    void task.promise
      .then((pdf) => {
        if (!alive) return;
        let saved = 0;
        try {
          saved = Number(localStorage.getItem(bookmark));
        } catch {}
        const target = Math.max(
          1,
          Math.min(
            pdf.numPages,
            citation?.start || (Number.isSafeInteger(saved) ? saved : 1),
          ),
        );
        setDocument(pdf);
        setPage(target);
        setInput(String(target));
      })
      .catch(() => {
        if (alive) {
          const message = 'PDF를 열 수 없습니다.';
          setError(message);
          onOpenError?.(message);
        }
      });
    return () => {
      alive = false;
      findRun.current++;
      void task.destroy().catch(() => {});
    };
  }, [url, onOpenError, bookmark, citation]);

  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const target = canvas.current,
      text = layer.current;
    if (!document || !target || !text || !width) return;
    let canceled = false;
    let rendering: RenderTask | undefined;
    let textLayer: TextLayer | undefined;
    setBoxes([]);
    setPainted(false);
    void (async () => {
      const sheet = await document.getPage(page);
      if (canceled) return;
      const natural = sheet.getViewport({ scale: 1 });
      const availableScale=Math.max(0.1,(width-(previewSize?0:28))/natural.width);
      const scale=fit ? (initialFit?Math.min(1,availableScale):availableScale) : zoom;
      const view = sheet.getViewport({ scale });
      // Bound the rendering buffer on high-DPI mobile screens and oversized pages.
      const ratio = Math.min(
        window.devicePixelRatio || 1,
        2,
        Math.sqrt(8_000_000 / (view.width * view.height)),
      );
      target.width = Math.ceil(view.width * ratio);
      target.height = Math.ceil(view.height * ratio);
      target.style.width = view.width + 'px';
      target.style.height = view.height + 'px';
      text.style.setProperty(
        '--total-scale-factor',
        String(scale * sheet.userUnit),
      );
      setSize({ width: view.width, height: view.height, scale });
      rendering = sheet.render({
        canvas: target,
        viewport: view,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      });
      await rendering.promise;
      if (canceled) return;
      textLayer = new TextLayer({
        textContentSource: sheet.streamTextContent(),
        container: text,
        viewport: view,
      });
      await textLayer.render().catch(() => {});
      if (canceled) return;
      setPainted(true);
      const quote =
        activeQuery || (citation?.start === page ? citation.text : '');
      if (quote) setBoxes(locate(text, quote));
    })().catch(() => {
      if (!canceled) setError('이 페이지를 표시할 수 없습니다.');
    });
    return () => {
      canceled = true;
      rendering?.cancel();
      textLayer?.cancel();
      text.replaceChildren();
    };
  }, [document, page, width, fit, initialFit, previewSize, zoom, activeQuery, citation]);

  function go(target: number) {
    if (!Number.isSafeInteger(target)) return;
    const next = Math.max(1, Math.min(maxPage, target));
    setPage(next);
    setInput(String(next));
    viewport.current?.scrollTo(0, 0);
    try {
      localStorage.setItem(bookmark, String(next));
    } catch {}
  }

  async function goToDestination(dest: Outline['dest']) {
    if (!document || !dest) return;
    try {
      const anchor = (typeof dest==='string' ? await document.getDestination(dest) : dest)?.[0];
      if (typeof anchor==='number') go(anchor+1);
      else if (anchor && typeof anchor==='object') go(await document.getPageIndex(anchor)+1);
    } catch { setNotice('목차 위치를 열 수 없습니다.'); }
  }

  async function search() {
    const term = fold(query);
    if (!document || !term) return;
    const run = ++findRun.current;
    setSearching(true);
    setNotice('');
    try {
      for (let n = 0; n < maxPage; n++) {
        const next =
          ((page + (activeQuery === query ? n : n - 1)) % maxPage) + 1;
        const sheet = await document.getPage(next);
        const text = await sheet.getTextContent();
        if (run !== findRun.current) return;
        if (
          fold(
            text.items.map((item) => ('str' in item ? item.str : '')).join(''),
          ).includes(term)
        ) {
          setActiveQuery(query);
          go(next);
          setNotice(next + '페이지에서 찾았습니다.');
          return;
        }
      }
      setActiveQuery('');
      setNotice('일치하는 문구가 없습니다.');
    } catch {
      if (run === findRun.current) setNotice('검색을 완료하지 못했습니다.');
    } finally {
      if (run === findRun.current) setSearching(false);
    }
  }

  const pageTools=(<form aria-label={localizedUi("ui.pdf-page-and-zoom")}
          onSubmit={(e) => {
            e.preventDefault();
            go(Number(input));
          }}
        >
          <button aria-label={localizedUi("ui.previous-page")} title={localizedUi("ui.previous-page")}
            type="button"
            onClick={() => go(page - 1)}
            disabled={page <= 1}
          >
            {previewSize?<ChevronUp size={17} aria-hidden/>:localizedUi("ui.previous-page")}
          </button>
          <label><LocalizedUiText id="ui.page"/>{' '}
            <input
              type="number"
              min="1"
              max={maxPage}
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
          </label>
          <span> / {maxPage}</span>
          <button aria-label={localizedUi("ui.move")} title={localizedUi("ui.go-to-entered-page")} disabled={!document}>{previewSize?<CornerDownLeft size={16} aria-hidden/>:localizedUi("ui.move")}</button>
          <button aria-label={localizedUi("ui.next-page")} title={localizedUi("ui.next-page")}
            type="button"
            onClick={() => go(page + 1)}
            disabled={page >= maxPage}
          >
            {previewSize?<ChevronDown size={17} aria-hidden/>:localizedUi("ui.next-page")}
          </button>
          <button aria-label={localizedUi("ui.fit-width")} title={localizedUi("ui.fit-width")} type="button" aria-pressed={fit && !initialFit} onClick={() => {setInitialFit(false);setFit(true)}}>
            {previewSize?<MoveHorizontal size={17} aria-hidden/>:localizedUi("ui.fit-width")}
          </button>
          <button
            type="button"
            aria-label={localizedUi("ui.zoom-out-pdf")} title={localizedUi("ui.zoom-out-pdf")}
            onClick={() => {
              setZoom(Math.max(0.25, (fit ? (size?.scale ?? 1) : zoom) - 0.25));
              setFit(false);
            }}
          >
            {previewSize?localizedUi("ui.a"):'−'}
          </button>
          <button
            type="button"
            aria-label={localizedUi("ui.zoom-in-pdf")} title={localizedUi("ui.zoom-in-pdf")}
            onClick={() => {
              setZoom(Math.min(4, (fit ? (size?.scale ?? 1) : zoom) + 0.25));
              setFit(false);
            }}
          >
            {previewSize?localizedUi("ui.a-3"):'+'}
          </button>
        </form>);
  const searchForm=(<form
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <SearchInput className="plain-search-input"
            aria-label={localizedUi("ui.search-pdf-document")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button aria-label={localizedUi("ui.find")} title={localizedUi("ui.find")} disabled={!document || searching || !query.trim()}>
            {previewSize?<Search size={17} aria-hidden/>:localizedUi("ui.find")}
          </button>
          <span role="status"><UiMessage text={notice}/></span>
        </form>);
  return (
    <>
      <div className="reading-tools">
        {outline.length>0 && <ReaderOutline label={localizedUi("ui.pdf-contents")} target={outlineTarget}>
          {outline.map((item,index)=><button type="button" key={index} style={{paddingInlineStart:8+Math.min(5,item.depth)*12}}
            onClick={()=>void goToDestination(item.dest)}>{item.title}</button>)}
        </ReaderOutline>}
        {controlsTarget ? createPortal(pageTools,controlsTarget) : pageTools}
        {previewSize && outlineTarget ? <ReaderSearchMenu target={outlineTarget}>{searchForm}</ReaderSearchMenu> : searchForm}
        {citation?.text && (
          <details
            open={painted && !boxes.length && !activeQuery ? true : undefined}
          >
            <summary><LocalizedUiText id="ui.quoted-passage"/></summary>
            <p>
              <CitedText
                text={citation.fullText}
                source={citation}
                segment={citation.segment}
                scrollToMark={false}
              />
            </p>
          </details>
        )}
      </div>
      {previewSize && maxPage>1 && <ContentEdges first={page<=1} last={page>=maxPage} turn={delta=>go(page+delta)}/>}
      <div ref={viewport} className="pdf-scroll">
        {error && <p role="alert"><UiMessage text={error}/></p>}
        {!painted && !error && <LoadingStatus preview><LocalizedUiText id="ui.loading-pdf-page"/></LoadingStatus>}
        <div
          className="pdf-sheet"
          data-painted={painted}
          style={
            size &&
            ({ width: size.width, height: size.height } as CSSProperties)
          }
          data-page={page}
        >
          <canvas ref={canvas} aria-label={'PDF ' + page + localizedUi("ui.page")} />
          <div className="textLayer" ref={layer} />
          {boxes.map((box, i) => (
            <span key={i} aria-hidden="true" className="pdf-hit" style={box} />
          ))}
        </div>
      </div>
    </>
  );
}
