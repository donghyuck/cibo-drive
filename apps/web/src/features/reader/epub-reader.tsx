import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import {createPortal} from 'react-dom';
import { LoadingStatus } from '../workspace/loading-status';
import { ChevronLeft, ChevronRight, Moon, Sun } from 'lucide-react';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
} from 'react';
import { ReaderOutline } from './reader-outline';
import { DriveTheme } from '../../shared/theme/drive-theme';
import { leafAt, firstTextOnLeaf, textPosition, rangeAtPosition, type TextPosition } from './book-pagination';
import { CitedText } from '../workspace/cited-text';
import { api, post } from '../../shared/api/drive-api';

type Chapter = {
  number: number;
  title: string;
  href: string;
  tocPath?: string[] | null;
  offset: number;
  count: number;
};
type Contents = {
  revision?: number;
  status: 'processing' | 'ready' | 'failed' | 'empty';
  reason: string | null;
  chapters: Chapter[];
};

// Replace only known legacy wrapping patterns. One code point replaces each
// newline so existing citation offsets and reading bookmarks stay valid.
function displayBookText(text: string) {
  return text
    .replace(/\b\d{4}\n년(?:\n\d{1,2}\n월(?:\n\d{1,2}\n일)?)?/gu,
      value => value.replace(/\n(?=[년월일])/gu,'\u2060').replaceAll('\n',' '))
    .replace(/([가-힣]+로\n\d{1,5}\n?길)\n(?=\d{1,5}\b)/gu,
      (_,road: string) => road.replaceAll('\n','\u2060')+' ')
    .replace(/(\bISBN(?:[- ](?:10|13))?)\n(\d{1,13}(?:\n?[-–]\n?[0-9Xx]{1,7}){0,4})(?![0-9Xx]|\n?[-–])/giu,
      (value,label: string,identifier: string) => {
        const digits = identifier.replace(/[-–\n]/gu,'');
        return /^(?:\d{13}|\d{9}[0-9Xx])$/u.test(digits)
          ? label+' '+identifier.replaceAll('\n','\u2060') : value;
      })
    .replace(/\b\d{2,3}\n[-–]\n\d{3,4}\n[-–]\n\d{4}\b/gu,value => value.replaceAll('\n','\u2060'));
}

export function EpubReader({
  fileId,
  initialSource,
  writable,
  readingAccount,
  outlineTarget,
  singlePage = false,
}: {
  fileId: string;
  initialSource?: {
    start: number;
    segment: number;
    offset: number;
    text: string;
  };
  writable: boolean;
  readingAccount?: string;
  outlineTarget?: HTMLElement | null;
  singlePage?: boolean;
}) {
  const {t:localizedUi}=useUiLocale();

  const path = 'files/' + encodeURIComponent(fileId);
  const [book, setBook] = useState<Contents | null>(null),
    [index, setIndex] = useState(0);
  const [text, setText] = useState<string[] | null>(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0);
  const { appearance, toggle: toggleTheme } = useContext(DriveTheme)!;
  const night = appearance === 'night';
  const stage = useRef<HTMLDivElement>(null);
  const flow = useRef<HTMLElement>(null);
  const anchor = useRef<Range | null>(null);
  const resume = useRef<TextPosition | null>(null);
  function readingKey(revision = 0) {
    return `cibo.reader.${readingAccount}.${fileId}.${revision}`;
  }
  function saveReading(
    revision: number | undefined,
    chapter: number,
    point?: TextPosition,
  ) {
    if (!readingAccount) return;
    try {
      localStorage.setItem(
        readingKey(revision),
        JSON.stringify({ chapter, point }),
      );
    } catch {}
  }
  const arrival = useRef<'start' | 'end' | 'citation'>('start');
  const [pages, setPages] = useState({
    first: 0,
    count: 1,
    visible: 1,
    stride: 0,
  });
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [fontSize, setFontSize] = useState(20);
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem('cibo.reader.fontSize'));
      if ([16, 18, 20, 22, 24, 26].includes(saved)) setFontSize(saved);
    } catch {
      // The reader also works when browser storage is unavailable.
    }
  }, []);
  function resize(size: number) {
    setFontSize(size);
    try {
      localStorage.setItem('cibo.reader.fontSize', String(size));
    } catch {
      // Keep the setting for this session.
    }
  }
  const chapter = book?.chapters[index];
  useEffect(() => {
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const b: Contents = await api(path + '/chapters', { signal: c.signal });
        if (c.signal.aborted) return;
        if (initialSource && b.status === 'ready') {
          const i = b.chapters.findIndex(
            (ch) => ch.number === initialSource.start,
          );
          if (i >= 0) {
            arrival.current = 'citation';
            setIndex(i);
          }
        }
        if (!initialSource && readingAccount && b.status === 'ready') {
          try {
            const saved = JSON.parse(localStorage.getItem(readingKey(b.revision)) ?? 'null');
            const number = typeof saved === 'number' ? saved : saved?.chapter;
            const i = b.chapters.findIndex(ch => ch.number === number);
            if (i >= 0) {
              setIndex(i);
              if (Number.isSafeInteger(saved?.point?.segment) && saved.point.segment>=0 &&
                Number.isSafeInteger(saved.point.offset) && saved.point.offset>=0) resume.current=saved.point;
            }
          } catch {}
        }
        setBook(b);
        if (b.status === 'processing') timer = setTimeout(load, 1500);
      } catch (e) {
        if (!c.signal.aborted) setError((e as Error).message);
      }
    }
    setError('');
    void load();
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [path, attempt, initialSource, readingAccount, fileId]);
  useEffect(() => {
    if (!chapter) return;
    const c = new AbortController();
    setText(null);
    setError('');
    async function loadChapter(ch: Chapter) {
      const segments: string[] = [];
      while (segments.length < ch.count) {
        const offset = ch.offset + segments.length;
        const result = await api(path + '/text?offset=' + offset, {
          signal: c.signal,
        });
        if (book?.revision !== undefined && result.revision !== book.revision)
          throw new Error(
            '책의 내용이 변경되었습니다. 최신 원본을 다시 열어 주세요.',
          );
        const batch = result.segments.slice(0, ch.count - segments.length);
        if (
          !batch.length ||
          batch.some((s: { start: number }) => s.start !== ch.number)
        )
          throw new Error('목차가 변경되었습니다. 책을 다시 열어 주세요.');
        segments.push(...batch.map((s: { text: string }) => s.text));
      }
      if (!c.signal.aborted) setText(segments);
    }
    void loadChapter(chapter).catch((e) => {
      if (!c.signal.aborted) setError(e.message);
    });
    return () => c.abort();
  }, [book?.revision, chapter, path]);

  useLayoutEffect(() => {
    const box = stage.current,
      article = flow.current;
    if (!box || !article || !text) return;
    function layout(box: HTMLDivElement, article: HTMLElement) {
      const width = box.clientWidth,
        height = box.clientHeight;
      if (!width || !height) return;
      const margin = Math.min(40, Math.max(16, Math.round(width * 0.037)));
      const gap = 2 * margin;
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const enoughSpace = width >= 2 * (fontSize * 22 + gap) && height >= 260;
      const visible = !singlePage && landscape && enoughSpace ? 2 : 1;
      const sheetWidth = Math.min(width, visible * (fontSize * 34 + gap));
      const stride = sheetWidth / visible;
      box.style.setProperty('--sheet-width', sheetWidth + 'px');
      box.style.setProperty('--sheet-margin', margin + 'px');
      article.style.columnCount = String(visible);
      article.style.columnGap = gap + 'px';
      const tail = article.lastElementChild?.getClientRects();
      const count = tail?.length
        ? leafAt(tail[tail.length - 1].left, article, stride) + 1
        : 1;
      if (resume.current) {
        anchor.current = rangeAtPosition(article,resume.current);
        resume.current = null;
      }
      const reference = anchor.current?.startContainer.isConnected
        ? anchor.current.getClientRects()[0]
        : null;
      const citation =
        arrival.current === 'citation'
          ? article.querySelector('mark')?.getClientRects()[0]
          : null;
      const rect = citation ?? reference;
      const leaf =
        arrival.current === 'end'
          ? count - 1
          : rect
            ? leafAt(rect.left, article, stride)
            : 0;
      const first = Math.floor(Math.min(count - 1, leaf) / visible) * visible;
      if (citation) {
        const mark = article.querySelector('mark')!;
        const range = document.createRange();
        const start = mark.firstChild!;
        range.setStart(start, 0);
        range.setEnd(start, Math.min(1, start.textContent?.length ?? 0));
        anchor.current = range;
      } else if (arrival.current === 'end')
        anchor.current = firstTextOnLeaf(article, first, stride);
      arrival.current = 'start';
      setPages({ first, count, visible, stride });
    }
    const recalculate = () => layout(box, article);
    recalculate();
    const observer = new ResizeObserver(recalculate);
    observer.observe(box);
    const orientation = window.matchMedia('(orientation: landscape)');
    orientation.addEventListener('change',recalculate);
    document.fonts.addEventListener('loadingdone', recalculate);
    return () => {
      observer.disconnect();
      orientation.removeEventListener('change',recalculate);
      document.fonts.removeEventListener('loadingdone', recalculate);
    };
  }, [text, fontSize, singlePage]);

  function go(i: number, destination: 'start' | 'end' = 'start') {
    if (i === index) {
      if (book) saveReading(book.revision, book.chapters[i].number);
      anchor.current = null;
      setPages((p) => ({ ...p, first: 0 }));
      return;
    }
    anchor.current = null;
    arrival.current = destination;
    setText(null);
    setIndex(i);
    if (book) saveReading(book.revision, book.chapters[i].number);
  }
  if (error) return <p role="alert"><UiMessage text={error}/></p>;
  if (!book || book.status === 'processing')
    return <LoadingStatus preview><LocalizedUiText id="ui.preparing-the-book-s-contents-and"/></LoadingStatus>;
  if (book.status === 'failed')
    return (
      <div>
        <p role="alert">{book.reason}</p>
        {writable && (
          <button
            onClick={async () => {
              try {
                await post(path + '/text/retry', {});
                setBook(null);
                setAttempt((v) => v + 1);
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          ><LocalizedUiText id="ui.extract-again"/></button>
        )}
      </div>
    );
  if (!chapter)
    return (
      <p><LocalizedUiText id="ui.no-readable-text-open-the-original"/></p>
    );
  function turn(direction: number) {
    if (!book || !chapter || !text || !flow.current) return;
    const first = pages.first + direction * pages.visible;
    if (first >= 0 && first < pages.count) {
      anchor.current = firstTextOnLeaf(flow.current, first, pages.stride);
      saveReading(book.revision, chapter.number, textPosition(anchor.current));
      setPages({ ...pages, first });
    } else if (direction < 0 && index > 0) go(index - 1, 'end');
    else if (direction > 0 && index + 1 < book.chapters.length) go(index + 1);
  }
  const atStart = !text || (index === 0 && pages.first === 0);
  const atEnd = !text || (index === book.chapters.length - 1 && pages.first + pages.visible >= pages.count);
  const preferences=(<div className="reader-preferences">
          <button
            aria-label={localizedUi("ui.dark-background")}
            aria-pressed={night}
            title={localizedUi("ui.switch-reading-background")}
            onClick={toggleTheme}
          >
            {night ? <Moon size={17} /> : <Sun size={17} />}
          </button>
          <div className="ebook-size" role="group" aria-label={localizedUi("ui.text-size")}>
            <button
              aria-label={localizedUi("ui.smaller-text")}
              disabled={fontSize <= 16}
              onClick={() => resize(fontSize - 2)}
            ><LocalizedUiText id="ui.a"/></button>
            <button
              aria-label={localizedUi("ui.larger-text")}
              disabled={fontSize >= 26}
              onClick={() => resize(fontSize + 2)}
            ><LocalizedUiText id="ui.a-2"/></button>
          </div>
        </div>);
  return (
    <section
      className="ebook"
      data-theme={night ? 'night' : 'paper'}
      data-layout={pages.visible === 2 ? 'spread' : 'single'}
      onKeyDown={(e) => {
        if (
          e.altKey ||
          e.ctrlKey ||
          e.metaKey ||
          e.shiftKey ||
          (e.target instanceof Element && e.target.closest('[popover]'))
        )
          return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          turn(e.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
    >
      <div className="ebook-controls">
        {book.chapters.length>0 && <ReaderOutline label={localizedUi("ui.chapter-contents")} target={outlineTarget}>
          {book.chapters.map((ch,i)=><button type="button" key={ch.number} aria-current={i===index?'location':undefined}
            onClick={()=>go(i)}><span>{ch.tocPath?.join(' › ')||ch.title}</span>
            <small>{ch.title!=='구간 '+ch.number?localizedUi("ui.section-2")+ch.number:''}</small></button>)}
        </ReaderOutline>}
        <span className="current-chapter">{chapter.title}</span>
        {singlePage && outlineTarget ? createPortal(preferences,outlineTarget) : preferences}
      </div>
      <div
        className="book-stage"
        ref={stage}
        tabIndex={0}
        role="region"
        aria-label={localizedUi("ui.book-text")}
        onTouchStart={(e) => {
          touch.current =
            e.touches.length === 1
              ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
              : null;
        }}
        onTouchCancel={() => {
          touch.current = null;
        }}
        onTouchEnd={(e) => {
          const start = touch.current;
          touch.current = null;
          if (
            !start ||
            !e.changedTouches.length ||
            window.getSelection()?.toString()
          )
            return;
          const dx = e.changedTouches[0].clientX - start.x,
            dy = e.changedTouches[0].clientY - start.y;
          if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy))
            turn(dx < 0 ? 1 : -1);
        }}
      >
        <div className="book-sheet">
          {text === null ? (
            <LoadingStatus preview><LocalizedUiText id="ui.loading-chapter"/></LoadingStatus>
          ) : (
            <div className="book-clip">
              <article
                ref={flow}
                className="book-flow"
                style={{
                  fontSize,
                  transform: `translateX(-${pages.first * pages.stride}px)`,
                }}
              >
                <header className="book-opening">
                  <small>{chapter.title !== '구간 '+chapter.number ? localizedUi("ui.section-2")+chapter.number : ''}</small>
                  <h3>{chapter.title}</h3>
                </header>
                {text.map((part, i) => (
                  <span className="book-segment" key={i} data-book-segment={chapter.offset+i}>
                    <CitedText
                      text={part}
                      displayText={displayBookText(part)}
                      segment={chapter.offset + i}
                      source={initialSource}
                      scrollToMark={false}
                    />
                  </span>
                ))}
              </article>
            </div>
          )}
          {text && (
            <div aria-hidden="true" className="book-folios">
              <span>{pages.first + 1}</span>
              {pages.visible === 2 && (
                <span>
                  {pages.first + 2 <= pages.count ? pages.first + 2 : ''}
                </span>
              )}
            </div>
          )}
        </div>
        {singlePage && <>
          <button type="button" className="ebook-edge ebook-edge-prev" aria-label={localizedUi("ui.previous-page")}
            disabled={atStart} onClick={()=>turn(-1)}><ChevronLeft aria-hidden="true" /></button>
          <button type="button" className="ebook-edge ebook-edge-next" aria-label={localizedUi("ui.next-page")}
            disabled={atEnd} onClick={()=>turn(1)}><ChevronRight aria-hidden="true" /></button>
        </>}
      </div>
      <nav className="ebook-turn" aria-label={localizedUi("ui.ebook-navigation")}>
        <button
          disabled={atStart}
          onClick={() => turn(-1)}
        >
          <ChevronLeft size={16} aria-hidden="true" /> <LocalizedUiText id="ui.previous"/></button>
        <span role="status"><LocalizedUiText id="ui.section"/> {index + 1} / {book.chapters.length}
          {text &&
            localizedUi("ui.section-0-1-2-pages", pages.first + 1, pages.visible === 2 && pages.first + 1 < pages.count ? '–' + Math.min(pages.first + 2, pages.count) : '', pages.count)}
        </span>
        <button
          disabled={atEnd}
          onClick={() => turn(1)}
        ><LocalizedUiText id="ui.next"/> <ChevronRight size={16} aria-hidden="true" />
        </button>
      </nav>
    </section>
  );
}
