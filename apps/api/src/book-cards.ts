export const bookCardsUri = 'ui://cibo-drive/book-comparison-v1.html';
export const bookCardsMime = 'text/html;profile=mcp-app';

export function bookCardsHtml(origin: string) {
  const driveOrigin = JSON.stringify(new URL(origin).origin).replaceAll(
    '<',
    '\\u003c',
  );
  return `<!doctype html>
<html lang="ko">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    :root {
      color-scheme: light dark;
      font:
        15px system-ui,
        sans-serif;
    }
    body {
      margin: 0;
      padding: 12px;
    }
    #books {
      display: grid;
      gap: 12px;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
    }
    article {
      border: 1px solid #86988b66;
      border-radius: 12px;
      padding: 14px;
      display: grid;
      grid-template-columns: 54px minmax(0, 1fr);
      gap: 12px;
      align-items: start;
    }
    .cover {
      display: grid;
      place-items: center;
      width: 54px;
      height: 75px;
      background: #416758;
      color: white;
      border-radius: 4px;
      overflow: hidden;
      font-size: 12px;
    }
    img {
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
    h2 {
      font-size: 1rem;
      margin: 0;
      overflow-wrap: anywhere;
    }
    p {
      line-height: 1.5;
      margin: 6px 0;
    }
    a {
      color: inherit;
      text-underline-offset: 3px;
    }
    a:focus-visible, summary:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 3px;
      border-radius: 4px;
    }
    a:hover, summary:hover {
      text-decoration: underline;
    }
    details {
      margin-top: 8px;
      overflow-wrap: anywhere;
    }
    details ul {
      padding-inline-start: 1.25em;
    }
    details li + li {
      margin-top: 6px;
    }
    details summary {
      cursor: pointer;
      line-height: 1.5;
      padding: 11px 0;
    }
    small {
      font-size: 13px;
      line-height: 1.5;
    }
  </style>
  <main id="books" aria-live="polite"></main>
  <script>
    const shelf = document.querySelector('main'),
      driveOrigin = ${driveOrigin};
    const language = (ko, en) => document.documentElement.lang === 'ko' ? ko : en;
    function setLocale(locale) {
      document.documentElement.lang = /^ko/i.test(locale || navigator.language) ? 'ko' : 'en';
    }
    setLocale();
    function add(parent, tag, text) {
      const el = document.createElement(tag);
      el.textContent = text;
      parent.append(el);
      return el;
    }
    function link(parent, label, url) {
      const a = add(parent, 'a', label);
      const target = new URL(url);
      if (target.origin !== driveOrigin) return a;
      a.href = target.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.onclick = (event) => {
        if (!hostOpen) return;
        event.preventDefault();
        send({ id: ++seq, method: 'ui/open-link', params: { url: a.href } });
      };
      return a;
    }
    function render(result, covers) {
      shelf.replaceChildren();
      const books = (result.structuredContent?.books || []).filter((b) =>
        Object.hasOwn(covers, b.fileId),
      );
      if (!books.length) {
        add(shelf, 'p', language('표시할 도서가 없습니다.', 'No books to display.'));
        return;
      }
      for (const book of books) {
        const card = add(shelf, 'article', ''),
          type = book.format || /\.(epub|pdf)$/i.exec(book.name || '')?.[1]?.toUpperCase() || language('도서', 'Book');
        const cover = add(card, 'div', type);
        cover.className = 'cover';
        const jpeg = covers[book.fileId];
        if (jpeg) {
          const img = new Image();
          img.alt = '';
          img.onload = () => cover.replaceChildren(img);
          img.src = 'data:image/jpeg;base64,' + jpeg;
        }
        const info = add(card, 'div', '');
        link(add(info, 'h2', ''), book.title, book.previewUrl);
        cover.setAttribute('aria-hidden','true');
        card.prepend(cover);
        if (book.author) add(info, 'small', book.author);
        const first = book.evidence[0];
        if (first) {
          const excerpt = Array.from(first.text.trim().replaceAll('\\n', ' '));
          add(info, 'p', excerpt.slice(0, 120).join('') + (excerpt.length > 120 ? '…' : ''));
        }
        add(info, 'small', book.evidence.length
          ? language(book.evidence.length + '개 근거 · 전체 본문 조각 ' + book.totalSegments + '개', 'Evidence: ' + book.evidence.length + ' · Text segments: ' + book.totalSegments)
          : language('확인된 근거가 없습니다.', 'No evidence found.'));
        if (book.toc?.length) {
          const toc = add(info, 'details', '');
          add(toc, 'summary', language('목차 보기', 'Table of contents'));
          const list = add(toc, 'ul', '');
          for (const entry of book.toc)
            link(add(list, 'li', ''), entry.label, entry.previewUrl);
        }
        if (book.evidence.length) {
          const evidence = add(info, 'details', '');
          add(evidence, 'summary', language('근거 보기', 'View evidence'));
          for (const hit of book.evidence) {
            add(evidence, 'p', hit.text);
            link(add(evidence, 'p', ''), hit.location + language(' 원문 열기', ' · Open source'), hit.previewUrl);
          }
        }
      }
    }
    let seq = 1,
      hostOpen = false,
      latest = null,
      coverRequest = 0;
    function refresh() {
      shelf.replaceChildren();
      coverRequest = 0;
      const books = latest?.structuredContent?.books || [];
      if (!books.length) {
        render(latest || {}, {});
        return;
      }
      shelf.textContent = language('자료 접근 권한을 확인하고 있습니다.', 'Checking access…');
      coverRequest = ++seq;
      send({
        id: coverRequest,
        method: 'tools/call',
        params: {
          name: 'get_comparison_covers',
          arguments: { items: books.map((b) => ({ fileId: b.fileId, revision: b.revision })), includeImages: books.some(b=>b.hasCover) },
        },
      });
    }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        shelf.replaceChildren();
        coverRequest = 0;
      } else if (latest) refresh();
    });

    const send = (msg) => parent.postMessage({ jsonrpc: '2.0', ...msg }, '*');
    addEventListener('message', (e) => {
      if (e.source !== parent || e.data?.jsonrpc !== '2.0') return;
      if (e.data.id === 1 && e.data.result) {
        setLocale(e.data.result.hostContext?.locale);
        hostOpen = !!e.data.result.hostCapabilities?.openLinks;
        send({ method: 'ui/notifications/initialized', params: {} });
      }
      if (coverRequest && e.data.id === coverRequest) {
        coverRequest = 0;
        if (e.data.error || e.data.result?.isError)
          shelf.textContent =
            language('카드를 열 수 없습니다. 연결 권한을 확인한 후 비교를 다시 요청하세요.', 'Check your access and request the comparison again.');
        else render(latest, e.data.result?._meta?.covers || {});
      }
      if (e.data.method === 'ui/notifications/tool-result') {
        latest = e.data.params;
        refresh();
      }
    });
    send({
      id: 1,
      method: 'ui/initialize',
      params: {
        appInfo: { name: 'Cibo Drive', version: '1.0.0' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      },
    });
  </script>
</html>`;
}
