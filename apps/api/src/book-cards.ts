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
      grid-template-columns: 54px 1fr;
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
    }
    small {
      opacity: 0.8;
    }
  </style>
  <main id="books" aria-live="polite"></main>
  <script>
    const shelf = document.querySelector('main'),
      driveOrigin = ${driveOrigin};
    function add(parent, tag, text) {
      const el = document.createElement(tag);
      el.textContent = text;
      parent.append(el);
      return el;
    }
    function render(result, covers) {
      shelf.replaceChildren();
      const books = (result.structuredContent?.books || []).filter((b) =>
        Object.hasOwn(covers, b.fileId),
      );
      if (!books.length) {
        add(shelf, 'p', '표시할 도서가 없습니다.');
        return;
      }
      for (const book of books) {
        const card = add(shelf, 'article', ''),
          type = book.name.split('.').pop().toUpperCase();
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
        add(info, 'h2', book.title);
        if (book.title !== book.name) add(info, 'small', book.name);
        if (book.author) add(info, 'small', book.author);
        const first = book.evidence[0];
        add(info, 'p', first ? first.text : '확인된 근거가 없습니다.');
        add(
          info,
          'small',
          '대표 근거 ' + book.evidence.length + '개 · 전체 본문 조각 ' + book.totalSegments + '개',
        );
        const target = new URL(first?.previewUrl || book.previewUrl);
        if (target.origin === driveOrigin) {
          const a = add(add(info, 'p', ''), 'a', first ? first.location + ' 열기' : '원문 열기');
          a.href = target.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.onclick = (e) => {
            if (hostOpen) {
              e.preventDefault();
              send({ id: ++seq, method: 'ui/open-link', params: { url: a.href } });
            }
          };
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
      shelf.textContent = '자료 접근 권한을 확인하고 있습니다.';
      coverRequest = ++seq;
      send({
        id: coverRequest,
        method: 'tools/call',
        params: {
          name: 'get_comparison_covers',
          arguments: { items: books.map((b) => ({ fileId: b.fileId, revision: b.revision })) },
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
        hostOpen = !!e.data.result.hostCapabilities?.openLinks;
        send({ method: 'ui/notifications/initialized', params: {} });
      }
      if (coverRequest && e.data.id === coverRequest) {
        coverRequest = 0;
        if (e.data.error || e.data.result?.isError)
          shelf.textContent =
            '카드를 열 수 없습니다. 연결 권한을 확인한 후 비교를 다시 요청하세요.';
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
