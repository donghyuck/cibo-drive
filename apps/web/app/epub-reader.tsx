import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Moon,
  Sun,
} from 'lucide-react';
import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { DriveTheme } from './drive-theme';
import { CitedText } from './cited-text';
import { api, post } from './drive-api';

type Chapter = {
  number: number;
  title: string;
  href: string;
  offset: number;
  count: number;
};
type Contents = {
  status: 'processing' | 'ready' | 'failed' | 'empty';
  reason: string | null;
  chapters: Chapter[];
};

export function EpubReader({
  fileId,
  initialSource,
  writable,
}: {
  fileId: string;
  initialSource?: {
    start: number;
    segment: number;
    offset: number;
    text: string;
  };
  writable: boolean;
}) {
  const path = 'files/' + encodeURIComponent(fileId);
  const [book, setBook] = useState<Contents | null>(null),
    [index, setIndex] = useState(0),
    [page, setPage] = useState(0);
  const [text, setText] = useState<ReactNode>(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0);
  const { appearance, toggle: toggleTheme } = useContext(DriveTheme);
  const night = appearance === 'night';
  const tocId = useId();
  const tocButton = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [index, page]);

  const [spread, setSpread] = useState(true);
  const [fontSize, setFontSize] = useState(20);
  useEffect(() => {
    try {
      setSpread(localStorage.getItem('cibo.reader.layout') !== 'single');
      const saved = Number(localStorage.getItem('cibo.reader.fontSize'));
      if ([16, 18, 20, 22, 24, 26].includes(saved)) setFontSize(saved);
    } catch {
      // The reader also works when browser storage is unavailable.
    }
  }, []);
  function toggleSpread() {
    setSpread(!spread);
    try {
      localStorage.setItem('cibo.reader.layout', spread ? 'single' : 'spread');
    } catch {}
  }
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
            const chapter = b.chapters[i];
            setIndex(i);
            setPage(
              Math.floor(
                Math.max(
                  0,
                  Math.min(
                    chapter.count - 1,
                    initialSource.segment - chapter.offset,
                  ),
                ) / 10,
              ),
            );
          }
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
  }, [path, attempt, initialSource]);
  useEffect(() => {
    if (!chapter) return;
    const c = new AbortController();
    setText(null);
    setError('');
    api(path + '/text?offset=' + (chapter.offset + page * 10), {
      signal: c.signal,
    })
      .then((data) => {
        if (!c.signal.aborted)
          setText(
            data.segments
              .filter((s: { start: number }) => s.start === chapter.number)
              .map((s: { text: string }, i: number) => (
                <CitedText
                  key={i}
                  text={s.text}
                  source={initialSource}
                  segment={chapter.offset + page * 10 + i}
                />
              )),
          );
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [chapter, page, path, initialSource]);
  function go(i: number, p = 0) {
    if (i === index && p === page) return;
    setText(null);
    setIndex(i);
    setPage(p);
  }
  if (error) return <p role="alert">{error}</p>;
  if (!book || book.status === 'processing')
    return <p role="status">책의 목차와 본문을 준비하고 있습니다.</p>;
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
          >
            다시 추출
          </button>
        )}
      </div>
    );
  if (!chapter)
    return (
      <p>읽을 수 있는 텍스트가 없습니다. 원본을 전자책 리더에서 확인하세요.</p>
    );
  function turn(direction: number) {
    if (!book || !chapter) return;
    const lastPage = Math.ceil(chapter.count / 10) - 1;
    if (direction < 0 && page > 0) go(index, page - 1);
    else if (direction < 0 && index > 0)
      go(index - 1, Math.ceil(book.chapters[index - 1].count / 10) - 1);
    else if (direction > 0 && page < lastPage) go(index, page + 1);
    else if (direction > 0 && index + 1 < book.chapters.length)
      go(index + 1, 0);
  }
  return (
    <section
      className="ebook"
      data-theme={night ? 'night' : 'paper'}
      data-layout={spread ? 'spread' : 'single'}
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
        <div className="reader-toc">
          <button ref={tocButton} popoverTarget={tocId} aria-label="목차 열기">
            <BookOpen size={17} /> 목차
          </button>
          <span className="current-chapter">{chapter.title}</span>
          <nav
            id={tocId}
            popover="auto"
            className="reader-toc-panel"
            aria-label="챕터 목차"
            onToggle={(e) => {
              const panel = e.currentTarget,
                anchor = tocButton.current?.getBoundingClientRect();
              if (!anchor || !panel.matches(':popover-open')) return;
              panel.style.left =
                Math.max(
                  8,
                  Math.min(
                    anchor.left,
                    window.innerWidth - panel.offsetWidth - 8,
                  ),
                ) + 'px';
              panel.style.top =
                Math.max(
                  8,
                  Math.min(
                    anchor.bottom + 6,
                    window.innerHeight - panel.offsetHeight - 8,
                  ),
                ) + 'px';
            }}
          >
            <h3>목차</h3>
            {book.chapters.map((ch, i) => (
              <button
                key={ch.number}
                aria-current={i === index ? 'location' : undefined}
                onClick={(e) => {
                  go(i, 0);
                  e.currentTarget
                    .closest<HTMLElement>('[popover]')
                    ?.hidePopover();
                }}
              >
                <span>{ch.title}</span>
                <small>{ch.number}장</small>
              </button>
            ))}
          </nav>
        </div>
        <div className="reader-preferences">
          <button
            className="reader-spread"
            aria-label="두 단으로 읽기"
            aria-pressed={spread}
            title="두 단으로 읽기"
            onClick={toggleSpread}
          >
            <Columns2 size={17} />
          </button>
          <button
            aria-label="어두운 배경"
            aria-pressed={night}
            title="읽기 배경 전환"
            onClick={toggleTheme}
          >
            {night ? <Moon size={17} /> : <Sun size={17} />}
          </button>
          <div className="ebook-size" role="group" aria-label="본문 글자 크기">
            <button
              aria-label="글자 작게"
              disabled={fontSize <= 16}
              onClick={() => resize(fontSize - 2)}
            >
              가−
            </button>
            <button
              aria-label="글자 크게"
              disabled={fontSize >= 26}
              onClick={() => resize(fontSize + 2)}
            >
              가＋
            </button>
          </div>
        </div>
      </div>
      <div
        className="ebook-scroll"
        ref={scroll}
        tabIndex={0}
        role="region"
        aria-label="책 본문"
      >
        <article className="ebook-page" style={{ fontSize }}>
          <small>제 {chapter.number} 장</small>
          <h3>{chapter.title}</h3>
          {text === null ? (
            <p role="status">불러오는 중…</p>
          ) : (
            <div className="ebook-prose">{text}</div>
          )}
        </article>
      </div>
      <nav className="ebook-turn" aria-label="전자책 본문 이동">
        <button disabled={index === 0 && page === 0} onClick={() => turn(-1)}>
          <ChevronLeft size={16} aria-hidden="true" /> 이전
        </button>
        <span role="status">
          {index + 1} / {book.chapters.length}장
          {chapter.count > 10 &&
            ` · 구간 ${page + 1} / ${Math.ceil(chapter.count / 10)}`}
        </span>
        <button
          disabled={
            index === book.chapters.length - 1 &&
            (page + 1) * 10 >= chapter.count
          }
          onClick={() => turn(1)}
        >
          다음 <ChevronRight size={16} aria-hidden="true" />
        </button>
      </nav>
    </section>
  );
}
