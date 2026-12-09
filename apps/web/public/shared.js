const main = document.querySelector('main');
const form = document.querySelector('form');
const statusLine = document.querySelector('#status');
const prev = document.querySelector('#prev');
const next = document.querySelector('#next');
let expiration;
let controller;

function clearDocument() {
  clearTimeout(expiration);
  controller?.abort();
  main.hidden = form.hidden = true;
  form.elements.token.value = '';
  document.querySelector('article').textContent = '';
  document.querySelector('h1').textContent = '';
  document.querySelector('#description').textContent = '';
}

async function load(offset) {
  clearDocument();
  const token = location.hash.slice(1);
  controller = new AbortController();
  const signal = controller.signal;
  statusLine.textContent = '공유 링크를 확인하고 있습니다.';
  try {
    const response = await fetch('/api/shared/view', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, offset }),
    });
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? '공유가 종료되었거나 유효하지 않은 링크입니다.'
          : '문서를 열지 못했습니다. 새로고침해 주세요.',
      );
    const data = await response.json();
    if (signal.aborted) return;
    const expires = new Date(data.expiresAt);
    function expire() {
      const remaining = expires.getTime() - Date.now();
      if (remaining > 0) {
        expiration = setTimeout(expire, Math.min(remaining, 2147483647));
        return;
      }
      clearDocument();
      statusLine.textContent = '공유 기간이 만료되었습니다.';
    }
    statusLine.textContent = '';
    document.querySelector('h1').textContent = data.name;
    document.querySelector('#description').textContent =
      (data.allowDownload ? '원본 다운로드 허용' : '열람 전용') +
      ' · ' +
      expires.toLocaleString('ko-KR') +
      ' 만료';
    document.querySelector('article').textContent =
      data.text ||
      (data.processing
        ? '본문을 준비하고 있습니다. 잠시 후 새로고침해 주세요.'
        : '미리 볼 수 있는 텍스트가 없습니다.');
    form.hidden = !data.allowDownload;
    if (data.allowDownload) form.elements.token.value = token;
    prev.hidden = offset === 0;
    next.hidden = data.nextOffset === null;
    prev.onclick = () => load(Math.max(0, offset - 20));
    next.onclick = () => load(data.nextOffset);
    main.hidden = false;
    window.scrollTo(0, 0);
    expire();
  } catch (error) {
    if (!signal.aborted) statusLine.textContent = error.message;
  }
}
window.addEventListener('hashchange', () => load(0));
window.addEventListener('pagehide', clearDocument);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) load(0);
});
load(0);
