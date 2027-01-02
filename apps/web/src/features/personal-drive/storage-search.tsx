import { UiMessage,useDriveLocale } from '../../shared/i18n/drive-language';
import { DocumentIcon } from '../reader/document-art';
import { ArrowUpRight,Search } from 'lucide-react';
import { useEffect,useRef,useState,type FormEvent } from 'react';
import { apiResponse,filePreviewUrl } from '../../shared/api/drive-api';
import { FileInformation } from '../team-drive/file-information';

import { type SearchHit,type SearchResult,base } from './personal-model';
import { PreviewDetailsPanel,PreviewMedia,PersonalFileDetails } from './personal-details';
function searchHitKey(hit: SearchHit) {
  return JSON.stringify([hit.href.split('?')[0], hit.id]);
}

function searchLocation(hit: SearchHit) {
  return [hit.source, ...hit.location.filter(part => part !== hit.source && 'OneDrive · ' + part !== hit.source)].join(' / ');
}

function SearchFileDetails({hit, onClose}: {hit: SearchHit; onClose: () => void}) {
  const {label} = useDriveLocale();
  const extension = hit.name.split('.').pop()?.toLowerCase();
  const [hrefPath, query] = hit.href.split('?');
  const personal = /^\/api\/(personal-drives\/[a-z0-9-]+)\/open$/i.exec(hrefPath);
  if (personal) {
    const params = new URLSearchParams(query);
    const root = params.get('root');
    if (root && params.get('item') === hit.id) {
      // Search hits lack the size and MIME metadata needed to enable the inline PDF viewer.
      const preview = /\.(avif|bmp|gif|heic|heif|jpe?g|png|webp)$/i.test(hit.name) ? 'image' : null;
      return <PersonalFileDetails entry={{id:hit.id,name:hit.name,preview}}
        path={personal[1]} root={root} location={searchLocation(hit)} onClose={onClose} />;
    }
  }

  const original = '/api/files/' + encodeURIComponent(hit.id);
  const reader = extension === 'pdf' || extension === 'epub' || extension === 'md';
  const viewer = reader ? '/?' + new URLSearchParams({read:'1',file:hit.id}) : filePreviewUrl(hit.id);
  return <PreviewDetailsPanel onClose={onClose}>
    <PreviewMedia key={original} src={original + (extension === 'pdf' ? '/preview' : '/thumbnail')} alt={hit.name} pdf={extension === 'pdf'} />
    <h3>{hit.name}</h3>
    <FileInformation file={hit} />
    <div className="search-file-actions">
      <a className="personal-item-link" href={viewer} target="_blank" rel="noreferrer">
        {reader ? label('전용 뷰어에서 열기','Open document viewer') : label('미리보기 열기','Open preview')}
        <ArrowUpRight size={14} aria-hidden />
      </a>
      <a className="personal-item-link" href={original}>{label('원본 다운로드','Download original')}</a>
    </div>
  </PreviewDetailsPanel>;
}

async function* storageSearchProgress(response: Response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    yield { ...await response.json() as SearchResult, done: true };
    return;
  }
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += value;
      let end: number;
      while ((end = pending.indexOf('\n\n')) !== -1) {
        const message = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (message.startsWith('data: '))
          yield JSON.parse(message.slice(6)) as SearchResult & { done: boolean };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function StorageSearch() {
  const { label } = useDriveLocale();
  const [question, setQuestion] = useState('');
  const [result, setResult] = useState<SearchResult>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const selection = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const selected = result?.results.find(hit => searchHitKey(hit) === selectedKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const searching = useRef<AbortController | null>(null);
  const lastSubmitted = useRef('');
  useEffect(() => () => searching.current?.abort(), []);
  useEffect(() => {
    if (selectedKey && matchMedia('(max-width: 850px)').matches)
      details.current?.scrollIntoView({block:'nearest'});
  }, [selectedKey]);
  async function submit(event?: FormEvent, retry = false) {
    event?.preventDefault();
    const text = retry ? lastSubmitted.current : question.trim();
    if (!text || searching.current) return;
    lastSubmitted.current = text;
    const controller = new AbortController();
    searching.current = controller;
    setBusy(true);
    setError('');
    if (!retry) {
      setSelectedKey(undefined);
      setResult(undefined);
    }
    try {
      const query = new URLSearchParams({ q: text, stream: '1' });
      const response = await apiResponse(base + '/search?' + query, { signal: controller.signal });
      for await (const update of storageSearchProgress(response)) {
        if (controller.signal.aborted) return;
        if (update.done) {
          setResult(update);
          return;
        }
        setResult(previous => ({
          results: [...new Map([...(previous?.results ?? []), ...update.results].map(hit=>[searchHitKey(hit),hit])).values()],
          failures: update.failures,
        }));
      }
      if (!controller.signal.aborted) setError(label('검색 응답이 중단됐습니다.', 'The search response was interrupted.'));
    } catch (failure) {
      if (!controller.signal.aborted) setError((failure as Error).message);
    } finally {
      searching.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <form className="personal-search" onSubmit={submit}>
        <label className="icon-search-field">
          <Search size={17} aria-hidden />
          <input aria-label={label('통합 검색어', 'Search across storage')} placeholder={label('팀 저장소와 개인 드라이브 검색', 'Search team and personal drives')}
            value={question} maxLength={200} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy || !question.trim()}>{label('검색', 'Search')}</button>
      </form>
      {busy && <p role="status">{result?.results.some(hit=>!hit.href.startsWith('/api/personal-drives/')) &&
        !result.results.some(hit=>hit.href.startsWith('/api/personal-drives/'))
        ? label('팀 문서 결과 표시됨 · 개인 드라이브 확인 중', 'Team results shown · checking personal drives')
        : label('저장소를 검색하는 중…', 'Searching storage…')}</p>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {(error || !!result?.failures.length) && !busy && <button type="button" onClick={()=>void submit(undefined,true)}>{label('다시 시도','Try again')}</button>}
      {result?.failures.map(({ source, reason }, index) => <p key={source + index} role="status">{source} · {reason}</p>)}
      {result && !busy && !result.results.length && <p>{label('검색 결과가 없습니다.', 'No results.')}</p>}
      {result && <div className={'personal-file-layout search-file-layout' + (selected ? ' with-details' : '')}>
        <div className="search-file-results">
        {([false,true] as const).map(personal=>{
          const hits = result.results.filter(hit=>hit.href.startsWith('/api/personal-drives/')===personal);
          if (!hits.length) return null;
          return <section key={String(personal)}>
            <h2>{personal ? 'OneDrive' : label('팀 드라이브','Team drives')}</h2>
            <ul className="personal-list">{hits.map(hit=><li key={searchHitKey(hit)} className={selectedKey === searchHitKey(hit) ? 'personal-file-selected' : undefined}>
              <span className="personal-provider-icon"><DocumentIcon name={hit.name}/></span>
              <div className="personal-item-copy">
                <button className="personal-item-link" type="button" aria-pressed={selectedKey === searchHitKey(hit)}
                  onClick={event => { selection.current = event.currentTarget; setSelectedKey(searchHitKey(hit)); }}>{hit.name}</button>
                <small>{searchLocation(hit)}</small>
              </div>
            </li>)}</ul>
          </section>;
        })}
        </div>
        {selected && <div ref={details} className="search-file-detail-slot"><SearchFileDetails key={selected.href} hit={selected} onClose={() => {
          setSelectedKey(undefined);
          selection.current?.focus();
        }} /></div>}
      </div>}
    </>
  );
}
