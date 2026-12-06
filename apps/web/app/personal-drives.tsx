import { ArrowLeft, ArrowUpRight, Cloud, File, Folder, Plus, Search, Upload } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';

export type PersonalWorkspace = 'plugins' | 'personal' | 'storage-search';
type Connection = { id: string; provider: 'onedrive'; configured: boolean; rootName: string | null };
type Catalog = { providers: { id: string; configured: boolean }[]; connections: Connection[] };
type Entry = { id: string; name: string; folder: boolean; size: number | null };
type FolderPage = { current: Entry; parentId: string | null; entries: Entry[]; cursor: string | null };
type SearchResult = {
  results: { id: string; name: string; location: string[]; href: string; source: string }[];
  failures: { source: string; reason: string }[];
};
const base = 'personal-drives';
const connectionName = (connection: Connection) => connection.rootName ? 'OneDrive · ' + connection.rootName : 'OneDrive';

export function PersonalDriveWorkspace({ mode, onMode, notice }: {
  mode: PersonalWorkspace;
  onMode: (mode: PersonalWorkspace) => void;
  notice: 'connected' | 'denied' | 'failed' | null;
}) {
  const { label } = useDriveLocale();
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api(base, { signal: controller.signal }).then(setCatalog).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [revision]);
  const open = (id: string) => {
    setSelected(id);
    onMode('personal');
  };
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  const active = catalog?.connections.find((item) => item.id === selected);
  const title = mode === 'plugins' ? label('플러그인', 'Plugins')
    : mode === 'personal' ? label('내 드라이브', 'My drives') : label('통합 검색', 'Search across storage');
  return (
    <section className="personal-workspace" aria-labelledby="personal-workspace-title">
      <header className="personal-heading">
        <h1 id="personal-workspace-title">{title}</h1>
        {mode === 'personal' && !active && (
          <button type="button" onClick={() => onMode('plugins')}>
            <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
          </button>
        )}
      </header>
      {mode === 'plugins' && notice && (
        <p role={notice === 'connected' ? 'status' : 'alert'}>
          {notice === 'connected' ? label('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.', 'OneDrive is connected. Select a folder to use.')
            : notice === 'denied' ? label('OneDrive 연결을 취소했습니다.', 'OneDrive connection canceled.')
              : label('OneDrive 연결에 실패했습니다. 다시 시도하세요.', 'Could not connect OneDrive. Try again.')}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {mode !== 'storage-search' && !error && !catalog && <p role="status">{label('연결 목록을 불러오는 중…', 'Loading connections…')}</p>}
      {mode === 'plugins' && catalog && (
        <>
          <section className="personal-section">
            <h2>{label('연결 가능한 저장소', 'Available storage')}</h2>
            <ul className="personal-list">
              {catalog.providers.map((provider) => (
                <li key={provider.id}>
                  <span className="personal-provider-icon"><Cloud size={21} aria-hidden /></span>
                  <div className="personal-item-copy">
                    <strong>OneDrive</strong>
                    <small>{label('개인 Microsoft 계정의 폴더를 연결합니다.', 'Connect a folder from a personal Microsoft account.')}</small>
                  </div>
                  {provider.configured ? (
                    <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
                      const { url } = await post(base + '/start', { provider: provider.id });
                      window.location.assign(url);
                    })}>{label('연결', 'Connect')}</button>
                  ) : <span className="personal-muted">{label('서버 설정 필요', 'Server setup required')}</span>}
                </li>
              ))}
            </ul>
          </section>
          <section className="personal-section">
            <h2>{label('내 연결', 'My connections')}</h2>
            {!catalog.connections.length && <p>{label('연결된 개인 드라이브가 없습니다.', 'No personal drives connected.')}</p>}
            <ul className="personal-list">
              {catalog.connections.map((entry) => (
                <li key={entry.id}>
                  <span className="personal-provider-icon"><Cloud size={20} aria-hidden /></span>
                  <strong className="personal-item-copy">{connectionName(entry)}</strong>
                  <div className="personal-actions">
                    <button type="button" onClick={() => open(entry.id)}>
                      {entry.configured ? label('열기', 'Open') : label('폴더 선택', 'Select folder')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => void run(async () => {
                      await api(base + '/' + entry.id, { method: 'DELETE' });
                      if (selected === entry.id) setSelected(undefined);
                      setRevision(n => n + 1);
                    })}>{label('연결 해제', 'Disconnect')}</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
      {mode === 'personal' && catalog && !active && (
        catalog.connections.length ? <ul className="personal-list">
          {catalog.connections.map((connection) => (
            <li key={connection.id}>
              <span className="personal-provider-icon"><Cloud size={20} aria-hidden /></span>
              <strong className="personal-item-copy">{connectionName(connection)}</strong>
              <button type="button" onClick={() => open(connection.id)}>
                {connection.configured ? label('열기', 'Open') : label('폴더 선택', 'Select folder')}
              </button>
            </li>
          ))}
        </ul> : <p>{label('플러그인에서 연결한 저장소가 여기에 표시됩니다.', 'Storage connected in Plugins appears here.')}</p>
      )}
      {mode === 'personal' && active && (
        <PersonalFolder key={active.id + active.configured} connection={active} onBack={() => setSelected(undefined)}
          onConfigured={() => setRevision(n => n + 1)} />
      )}
      {mode === 'storage-search' && <StorageSearch />}
    </section>
  );
}

function PersonalFolder({ connection, onBack, onConfigured }: {
  connection: Connection; onBack: () => void; onConfigured: () => void;
}) {
  const { label } = useDriveLocale();
  const [folder, setFolder] = useState<string>();
  const [result, setResult] = useState<FolderPage>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const path = base + '/' + connection.id;
  const selecting = !connection.configured;
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (folder) query.set('folder', folder);
    if (selecting) query.set('select', '1');
    setLoading(true);
    setResult(undefined);
    setError('');
    api(path + '/folder?' + query, { signal: controller.signal }).then(setResult).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [folder, path, revision, selecting]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <div>
      <div className="personal-folder-bar">
        <button type="button" disabled={busy} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />{label('내 드라이브 목록', 'My drives list')}
        </button>
        <h2>{result?.current.name || connectionName(connection)}</h2>
        <div className="personal-actions">
          {result?.parentId && <button type="button" disabled={busy || loading} onClick={() => setFolder(result.parentId ?? undefined)}>
            {label('상위 폴더', 'Parent folder')}
          </button>}
          {selecting && result && (
            <button type="button" className="primary" disabled={busy || loading} onClick={() => void run(async () => {
              await post(path + '/root', { folder: result.current.id });
              onConfigured();
            })}>{label('이 폴더 연결', 'Connect this folder')}</button>
          )}
          {!selecting && result && (
            <label className="personal-upload">
              <Upload size={16} aria-hidden />
              {label('파일 업로드', 'Upload file')}
              <input type="file" disabled={busy || loading} onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file) return;
                void run(async () => {
                  if (file.size > 16 * 1024 ** 2)
                    throw new Error(label('파일당 최대 16 MiB까지 올릴 수 있습니다.', 'Files can be up to 16 MiB.'));
                  const query = new URLSearchParams({ name: file.name, folder: result.current.id });
                  await api(path + '/upload?' + query, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
                  setRevision(n => n + 1);
                });
              }} />
            </label>
          )}
        </div>
      </div>
      {selecting && <p className="personal-muted">{label('이 폴더와 하위 항목을 Cibo Drive에서 사용할 수 있습니다.', 'Cibo Drive can access this folder and its descendants.')}</p>}
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">{label('폴더를 불러오는 중…', 'Loading folder…')}</p>}
      {busy && <p role="status">{label('OneDrive 요청을 처리하는 중…', 'Working with OneDrive…')}</p>}
      {result && !result.entries.length && <p>{label('표시할 항목이 없습니다.', 'No items to display.')}</p>}
      {result && (
        <ul className="personal-list">
          {result.entries.map((entry) => (
            <li key={entry.id}>
              <span className="personal-provider-icon">{entry.folder ? <Folder size={19} aria-hidden /> : <File size={19} aria-hidden />}</span>
              {entry.folder ? <button className="personal-item-link" type="button" disabled={busy || loading} onClick={() => setFolder(entry.id)}>{entry.name}</button>
                : <a className="personal-item-link" href={'/api/' + path + '/open?item=' + encodeURIComponent(entry.id)} target="_blank" rel="noreferrer">{entry.name}<ArrowUpRight size={14} aria-hidden /></a>}
              {entry.size != null && !entry.folder && <small className="personal-muted">{entry.size.toLocaleString()} B</small>}
            </li>
          ))}
        </ul>
      )}
      {result?.cursor && (
        <button type="button" disabled={busy || loading} onClick={() => void run(async () => {
          const query = new URLSearchParams({ folder: result.current.id, cursor: result.cursor! });
          if (selecting) query.set('select', '1');
          const next: FolderPage = await api(path + '/folder?' + query);
          setResult({ ...next, entries: [...new Map([...result.entries, ...next.entries].map((entry) => [entry.id, entry])).values()] });
        })}>{label('더 불러오기', 'Load more')}</button>
      )}
    </div>
  );
}

function StorageSearch() {
  const { label } = useDriveLocale();
  const [question, setQuestion] = useState('');
  const [result, setResult] = useState<SearchResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!question.trim() || busy) return;
    setBusy(true);
    setError('');
    setResult(undefined);
    try { setResult(await api(base + '/search?' + new URLSearchParams({ q: question.trim() }))); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <>
      <form className="personal-search" onSubmit={submit}>
        <label>
          <Search size={18} aria-hidden />
          <input aria-label={label('통합 검색어', 'Search across storage')} placeholder={label('팀 저장소와 개인 드라이브 검색', 'Search team and personal drives')}
            value={question} maxLength={200} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy || !question.trim()}>{label('검색', 'Search')}</button>
      </form>
      {busy && <p role="status">{label('저장소를 검색하는 중…', 'Searching storage…')}</p>}
      {error && <p role="alert">{error}</p>}
      {result?.failures.map(({ source, reason }, index) => <p key={source + index} role="status">{source} · {reason}</p>)}
      {result && !result.results.length && <p>{label('검색 결과가 없습니다.', 'No results.')}</p>}
      {result && (
        <ul className="personal-list">
          {result.results.map(({ id, name, href, source, location }) => (
            <li key={href + id}>
              <span className="personal-provider-icon"><File size={19} aria-hidden /></span>
              <div className="personal-item-copy">
                <a href={href} target="_blank" rel="noreferrer">{name}</a>
                <small>{[source, ...location.filter(part => part !== source)].join(' / ')}</small>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
