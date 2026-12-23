try {
  const theme = localStorage.getItem('cibo.appearance');
  if (theme === 'night' || theme === 'day') document.documentElement.dataset.appearance = theme;
} catch {}
const main = document.querySelector('main');
const form = document.querySelector('form');
const statusLine = document.querySelector('#status');
const prev = document.querySelector('#prev');
const next = document.querySelector('#next');
let expiration;
let controller;

const languagePicker = document.querySelector('#language');
let language = 'en';
let copy = null;
let currentData = null;
let statusKey = 'checking';
let initialized=false;
let localeRequest=0;
function chooseInitialLanguage() {
  try { const saved = localStorage.getItem('cibo-language'); if (saved==='ko'||saved==='en') return saved; } catch {}
  return (navigator.languages || [navigator.language]).map(value=>value.split('-')[0].toLowerCase()).find(value=>value==='ko'||value==='en') || 'en';
}
async function applyLanguage(nextLanguage) {
  const request=++localeRequest;
  try {
    const response=await fetch('/shared-locales/'+nextLanguage+'.json',{credentials:'omit'});
    if(!response.ok)throw new Error('Could not load language');
    const nextCopy=await response.json();
    if(request!==localeRequest)return;
    language=nextLanguage;copy=nextCopy;document.documentElement.lang=language;document.title=copy.title;
    languagePicker.setAttribute('aria-label',copy.language);
    form.querySelector('button').textContent=copy.download;
    document.querySelector('nav').setAttribute('aria-label',copy.navigation);
    prev.textContent=copy.prev;next.textContent=copy.next;
    statusLine.textContent=statusKey?copy[statusKey]:'';
    if(currentData)renderDescription(currentData);
    if(!initialized){initialized=true;void load(0);}
  } catch {
    if(request!==localeRequest)return;
    languagePicker.value=language;
    if(!copy)statusLine.textContent='Could not load the shared document. Refresh the page.';
  }
}
function showStatus(key) {statusKey=key;statusLine.textContent=key?copy?.[key]??statusLine.textContent:'';}
function renderDescription(data) {
  document.querySelector('#description').textContent=(data.allowDownload?copy.downloadAllowed:copy.readOnly)+' · '+new Date(data.expiresAt).toLocaleString(language)+' '+copy.expiry;
  document.querySelector('article').textContent=data.text||(data.processing?copy.processing:copy.empty);
}
function clearDocument() {
  clearTimeout(expiration);
  controller?.abort();
  main.hidden = form.hidden = true;
  form.elements.token.value = '';
  document.querySelector('article').textContent = '';
  document.querySelector('h1').textContent = '';
  document.querySelector('#description').textContent = '';
  currentData=null;
}

async function load(offset) {
  if(!copy)return;
  clearDocument();
  const token = location.hash.slice(1);
  controller = new AbortController();
  const signal = controller.signal;
  showStatus('checking');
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
          ? 'unavailable'
          : 'failed',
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
      showStatus('expired');
    }
    showStatus(null);
    document.querySelector('h1').textContent=data.name;
    currentData=data;renderDescription(data);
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
    if (!signal.aborted) showStatus(error.message==='unavailable'?'unavailable':'failed');
  }
}
window.addEventListener('hashchange', () => load(0));
window.addEventListener('pagehide', clearDocument);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) load(0);
});
languagePicker.value=chooseInitialLanguage();
languagePicker.addEventListener('change',()=>{
  try { localStorage.setItem('cibo-language',languagePicker.value); } catch {}
  void applyLanguage(languagePicker.value);
});
window.addEventListener('storage',event=>{if(event.key==='cibo-language'||event.key===null){languagePicker.value=chooseInitialLanguage();void applyLanguage(languagePicker.value);}});
window.addEventListener('languagechange',()=>{languagePicker.value=chooseInitialLanguage();void applyLanguage(languagePicker.value);});
void applyLanguage(languagePicker.value);
