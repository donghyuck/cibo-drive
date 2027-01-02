import {SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { LoadingStatus } from '../workspace/loading-status';
import {ScrollEdges} from './content-edges';
import { ReaderOutline } from './reader-outline';
import {ReaderSearchMenu} from './reader-search-menu';
import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { uniqueQuoteRange } from './rendered-text-range';
import { CitedText, type Citation } from '../workspace/cited-text';

type Source = Citation & { start: number; unit: string; fullText: string };
const lineProps = (node?: {
  position?: { start: { line: number }; end: { line: number } };
}) => ({
  'data-first-line': node?.position?.start.line,
  'data-last-line': node?.position?.end.line,
});
const content: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
  h1: ({ node, children }) => <h2 {...lineProps(node)}>{children}</h2>,
  h2: ({ node, children }) => <h3 {...lineProps(node)}>{children}</h3>,
  h3: ({ node, children }) => <h4 {...lineProps(node)}>{children}</h4>,
  h4: ({ node, children }) => <h5 {...lineProps(node)}>{children}</h5>,
  h5: ({ node, children }) => <h6 {...lineProps(node)}>{children}</h6>,
  h6: ({ node, children }) => <h6 {...lineProps(node)}>{children}</h6>,
  p: ({ node, children }) => <p {...lineProps(node)}>{children}</p>,
  li: ({ node, children }) => <li {...lineProps(node)}>{children}</li>,
  pre: ({ node, children }) => <pre {...lineProps(node)}>{children}</pre>,
  tr: ({ node, children }) => <tr {...lineProps(node)}>{children}</tr>,
  table: ({ children }: ComponentProps<'table'>) => (
    <div className="markdown-table">
      <table>{children}</table>
    </div>
  ),
};

export function MarkdownReader({
  compactSearch=false,
  url,
  bookmark,
  source,
  outlineTarget,
  onOpenError,
}: {
  compactSearch?:boolean;
  url: string;
  bookmark: string;
  source?: Source;
  outlineTarget?: HTMLElement | null;
  onOpenError?: (message: string) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const [raw, setRaw] = useState<string>();
  const [error, setError] = useState('');
  const [outline, setOutline] = useState<{ line: number; title: string }[]>([]);
  const [query, setQuery] = useState('');
  const [searchResult, setSearchResult] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLElement>(null);
  const result = useRef<Element | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok || response.headers.get('content-type')?.includes('text/html')) throw new Error('Markdown 원문을 열 수 없습니다.');
        const bytes = new Uint8Array(await response.arrayBuffer());
        const encoding =
          bytes[0] === 0xff && bytes[1] === 0xfe
            ? 'utf-16le'
            : bytes[0] === 0xfe && bytes[1] === 0xff
              ? 'utf-16be'
              : 'utf-8';
        if (!controller.signal.aborted)
          setRaw(new TextDecoder(encoding).decode(bytes));
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.message);
          onOpenError?.(e.message);
        }
      });
    return () => controller.abort();
  }, [url, onOpenError]);

  useEffect(() => {
    const article = body.current;
    if (!article || raw === undefined) return;
    const blocks = Array.from(
      article.querySelectorAll<HTMLElement>('[data-first-line]'),
    );
    setOutline(
      blocks
        .filter((el) => /^H[2-6]$/.test(el.tagName))
        .map((el) => ({
          line: Number(el.dataset.firstLine),
          title: el.textContent ?? '',
        })),
    );
    let line = source?.start;
    if (!line) {
      try {
        line = Number(localStorage.getItem(bookmark));
      } catch {}
    }
    const first = source
      ? source.start +
        (Array.from(source.fullText)
          .slice(0, source.offset)
          .join('')
          .match(/\n/g)?.length ?? 0)
      : 0;
    const last = first + (source?.text.match(/\n/g)?.length ?? 0);
    if (source) line = first;
    const cited = blocks.filter(
      (block) =>
        first &&
        Number(block.dataset.lastLine) >= first &&
        Number(block.dataset.firstLine) <= last,
    );
    // Use the line outline as the fallback when Markdown syntax changes the rendered text.
    if (source?.text && CSS.highlights && typeof Highlight !== 'undefined') {
      const nodes: Node[] = [];
      for (const block of cited.filter(
        (el) => !cited.some((child) => el !== child && el.contains(child)),
      )) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) nodes.push(walker.currentNode);
      }
      const match = uniqueQuoteRange(nodes, source.text);
      if (match) CSS.highlights.set('cibo-citation', new Highlight(match));
    }
    for (const block of cited) block.dataset.citation = 'true';
    if (line)
      blocks
        .find((el) => Number(el.dataset.lastLine) >= line)
        ?.scrollIntoView({ block: 'center' });
    return () => {
      CSS.highlights?.delete('cibo-citation');
    };
  }, [raw, bookmark, source]);

  function savePosition() {
    const area = scroll.current;
    if (!area || !body.current) return;
    const top = area.getBoundingClientRect().top;
    const block = Array.from(
      body.current.querySelectorAll<HTMLElement>('[data-first-line]'),
    ).find((el) => el.getBoundingClientRect().bottom > top);
    if (block) {
      try {
        localStorage.setItem(bookmark, block.dataset.firstLine!);
      } catch {}
    }
  }

  if (error) return <p role="alert"><UiMessage text={error}/></p>;
  if (raw === undefined) return <LoadingStatus preview><LocalizedUiText id="ui.opening-markdown"/></LoadingStatus>;
  const searchForm=(<form
          onSubmit={(event) => {
            event.preventDefault();
            const term = query.trim().toLocaleLowerCase();
            if (!term || !body.current) return;
            const matches = Array.from(
              body.current.querySelectorAll('[data-first-line]'),
            ).filter((el) =>
              el.textContent?.toLocaleLowerCase().includes(term),
            );
            result.current?.removeAttribute('data-search-hit');
            const next =
              matches[(matches.indexOf(result.current!) + 1) % matches.length];
            result.current = next ?? null;
            setSearchResult(
              next
                ? matches.indexOf(next) + 1 + ' / ' + matches.length + ' 구간'
                : '일치하는 구간 없음',
            );
            next?.setAttribute('data-search-hit', 'true');
            next?.scrollIntoView({ block: 'center' });
          }}
        >
          <SearchInput className="plain-search-input"
            aria-label={localizedUi("ui.search-markdown-document")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button disabled={!query.trim()} aria-label={localizedUi("ui.next-result")} title={localizedUi("ui.next-search-result")}>{compactSearch?<ChevronDown size={16}/>:localizedUi("ui.next-result")}</button>
          <span role="status">{searchResult}</span>
        </form>);
  return (
    <>
      <div className="reading-tools">
        {outline.length > 0 && (
          <ReaderOutline label={localizedUi("ui.markdown-contents")} target={outlineTarget}>
            {outline.map(({line,title}) => <button type="button" key={line} onClick={()=>
              body.current?.querySelector('[data-first-line="'+line+'"]')?.scrollIntoView({block:'start'})
            }>{title}</button>)}
          </ReaderOutline>
        )}
        {compactSearch ? outlineTarget && <ReaderSearchMenu target={outlineTarget} onClose={()=>{result.current?.removeAttribute('data-search-hit');result.current=null;setSearchResult('')}}>{searchForm}</ReaderSearchMenu> : searchForm}
        {source?.text && (
          <details>
            <summary><LocalizedUiText id="ui.quoted-passage"/></summary>
            <p>
              <CitedText
                text={source.fullText}
                source={source}
                segment={source.segment}
                scrollToMark={false}
              />
            </p>
          </details>
        )}
      </div>
      {compactSearch && <ScrollEdges viewport={scroll}/>}
      <div ref={scroll} className="markdown-scroll" onScroll={savePosition}>
        <article ref={body} className="markdown-paper">
          <Markdown skipHtml remarkPlugins={[remarkGfm]} components={content}>
            {raw}
          </Markdown>
        </article>
      </div>
    </>
  );
}
