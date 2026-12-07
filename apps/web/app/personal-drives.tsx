import { ArrowLeft, ArrowUpRight, Cloud, File, Folder, Plus, Search, Upload, X } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, apiResponse, filePreviewUrl, post, uploadFile } from './drive-api';
import { useDriveLocale } from './drive-language';
import { fileSize } from './file-table';
import { UploadFeedback, type UploadFailure } from './upload-feedback';
import { OperationNoticeContext } from './operation-toast';
import {WorkspaceHero} from './workspace-hero';
import { ContentSkeleton } from './content-skeleton';
import { FileInformation } from './file-information';
import { WorkspacePage } from '../design-preview/workspace-page';
import { OneDriveLogo } from '../design-preview/onedrive-logo';

export type PersonalWorkspace = 'plugins' | 'personal' | 'storage-search';
type DriveRoot = { id: string; name: string };
export type Connection = { id: string; provider: 'onedrive'; configured: boolean; rootName: string | null; roots: DriveRoot[] };
type Catalog = { providers: { id: string; configured: boolean }[]; connections: Connection[] };
type Entry = {
  id: string; name: string; folder: boolean; size: number | null;
  mimeType: string | null; createdAt: string | null; modifiedAt: string | null; preview: 'image' | 'pdf' | null;
};
type FolderPage = { current: Entry; parentId: string | null; entries: Entry[]; cursor: string | null };
type SearchHit = { id: string; name: string; location: string[]; href: string; source: string };
type SearchResult = {
  results: SearchHit[];
  failures: { source: string; reason: string }[];
};
const base = 'personal-drives';
const connectionName = (connection: Connection) => connection.rootName ? 'OneDrive · ' + connection.rootName : 'OneDrive';

export function PersonalDriveWorkspace({ mode, onMode, notice, initialConnection, initialRoot, onConnections }: {
  mode: PersonalWorkspace;
  initialConnection?:string;initialRoot?:string;
  onMode: (mode: PersonalWorkspace) => void;
  onConnections: (connections: Connection[]) => void;
  notice: 'connected' | 'denied' | 'failed' | null;
}) {
  const { label } = useDriveLocale();
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<string|undefined>(initialConnection);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pluginTab, setPluginTab] = useState<'browse'|'connected'>(notice === 'connected' ? 'connected' : 'browse');
  const [disconnect, setDisconnect] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    api(base, { signal: controller.signal }).then(setCatalog).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [revision]);
  useEffect(() => { if (catalog) onConnections(catalog.connections); }, [catalog, onConnections]);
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
  if (mode === 'plugins') return <WorkspacePage title={label('플러그인','Plugins')} scene="plugins">
    <div className="plugin-switch" role="group" aria-label={label('플러그인 보기','Plugin views')}>
      <button type="button" aria-pressed={pluginTab === 'browse'} onClick={() => setPluginTab('browse')}>{label('둘러보기','Browse')}</button>
      <button type="button" aria-pressed={pluginTab === 'connected'} onClick={() => setPluginTab('connected')}>{label('내 연결','My connections')}</button>
    </div>
    {notice && <p role={notice === 'connected' ? 'status' : 'alert'}>
      {notice === 'connected' ? label('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.', 'OneDrive is connected. Select a folder to use.')
        : notice === 'denied' ? label('OneDrive 연결을 취소했습니다.', 'OneDrive connection canceled.')
          : label('OneDrive 연결에 실패했습니다. 다시 시도하세요.', 'Could not connect OneDrive. Try again.')}
    </p>}
    {error && <p role="alert">{error}</p>}
    <header><h2>{pluginTab === 'browse' ? label('개인 저장소','Personal storage') : label('연결된 저장소','Connected storage')}</h2></header>
    {!catalog && !error && <ContentSkeleton label={label('연결 목록을 불러오는 중…','Loading connections…')} />}
    {catalog && (pluginTab === 'browse' ? catalog.providers.map(provider => <article key={provider.id} className="plugin-card">
      <OneDriveLogo />
      <div><strong>Microsoft OneDrive</strong><p>{label('개인 Microsoft 계정의 OneDrive를 연결해 폴더를 탐색합니다.', 'Connect your personal Microsoft account to browse OneDrive folders.')}</p></div>
      <div className="plugin-actions">
        {!!catalog.connections.length && <button type="button" onClick={() => setPluginTab('connected')}>{label('연결 보기','View connections')}</button>}
        {provider.configured ? <button type="button" className={catalog.connections.length ? undefined : 'preview-primary'}
          disabled={busy} onClick={() => void run(async () => {
            const {url} = await post(base + '/start', {provider:provider.id});
            window.location.assign(url);
          })}>{label('연결','Connect')}</button>
          : <span className="personal-muted">{label('서버 설정 필요','Server setup required')}</span>}
      </div>
    </article>) : catalog.connections.length ? catalog.connections.map(entry => <article className="plugin-card" key={entry.id}>
      <OneDriveLogo />
      <div><strong>{connectionName(entry)}</strong><p>Microsoft OneDrive</p></div>
      <div className="plugin-actions">
        <button type="button" disabled={busy} onClick={() => open(entry.id)}>
          {entry.configured ? label('열기','Open') : label('폴더 선택','Select folder')}
        </button>
        {disconnect === entry.id ? <>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await api(base + '/' + entry.id, {method:'DELETE'});
            if (selected === entry.id) setSelected(undefined);
            setDisconnect(undefined);
            setRevision(n => n + 1);
          })}>{label('해제 확인','Confirm disconnect')}</button>
          <button type="button" disabled={busy} onClick={() => setDisconnect(undefined)}>{label('취소','Cancel')}</button>
        </> : <button type="button" disabled={busy} onClick={() => setDisconnect(entry.id)}>{label('연결 해제','Disconnect')}</button>}
      </div>
    </article>) : <p>{label('연결된 OneDrive가 없습니다.','No OneDrive accounts connected.')}</p>)}
  </WorkspacePage>;

  const title = mode === 'personal' ? label('개인 저장소','Personal storage') : label('통합 검색','Search across storage');
  return (
    <section className="personal-workspace" aria-labelledby="personal-workspace-title">
      <WorkspaceHero className="personal-heading" scene={mode==='personal'?'personal':'netConnect'}>
        <h1 id="personal-workspace-title">{title}</h1>
        {mode === 'personal' && !active && (
          <button type="button" onClick={() => onMode('plugins')}>
            <Plus size={16} aria-hidden />{label('연결 추가', 'Add connection')}
          </button>
        )}
      </WorkspaceHero>
      {error && <p role="alert">{error}</p>}
      {mode === 'personal' && !error && !catalog && <p role="status">{label('연결 목록을 불러오는 중…','Loading connections…')}</p>}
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
        <PersonalFolder key={active.id} connection={active} initialRoot={initialRoot} onBack={() => { setSelected(undefined); setPluginTab('connected'); onMode('plugins'); }}
          onChange={(updated) => setCatalog(current => current && ({
            ...current, connections: current.connections.map(item => item.id === updated.id ? updated : item),
          }))} />
      )}
      {mode === 'storage-search' && <StorageSearch />}
    </section>
  );
}

function PersonalFolder({ connection, onBack, onChange, initialRoot }: {
  initialRoot?:string; connection: Connection; onBack: () => void; onChange: (connection: Connection) => void;
}) {
  const { label } = useDriveLocale();
  const [folder, setFolder] = useState<string>();
  const [rootId, setRootId] = useState<string|undefined>(initialRoot);
  const [adding, setAdding] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string>();
  const [result, setResult] = useState<FolderPage>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uploadWarning, setUploadWarning] = useState('');
  const [uploadProgress,setUploadProgress] = useState<number>();
  const [uploadBusy,setUploadBusy] = useState(false);
  const [uploadFailure,setUploadFailure] = useState<(UploadFailure & {destination: {folder:string; root:string; label:string}})|null>(null);
  const uploadLock = useRef(false);
  const notify = useContext(OperationNoticeContext);
  const [revision, setRevision] = useState(0);
  const path = base + '/' + connection.id;
  const roots = connection.roots;
  const root = roots.find(item => item.id === rootId) ?? roots[0];
  const selectedId = root?.id;
  const selecting = adding || !selectedId;
  const inspected = result?.entries.find(item => item.id === selectedFile && !item.folder);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (folder) query.set('folder', folder);
    if (selecting) query.set('select', '1');
    else if (selectedId) query.set('root', selectedId);
    setLoading(true);
    setResult(undefined);
    setSelectedFile(undefined);
    setError('');
    api(path + '/folder?' + query, { signal: controller.signal }).then(setResult).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [folder, path, revision, selecting, selectedId]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  async function upload(file: File, destination: {folder:string; root:string; label:string}) {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setBusy(true);
    setUploadBusy(true);
    setUploadProgress(undefined);
    setUploadFailure(null);
    setUploadWarning('');
    try {
      if (file.size > 16 * 1024 ** 2)
        throw new Error(label('파일당 최대 16 MiB까지 올릴 수 있습니다.', 'Files can be up to 16 MiB.'));
      const query = new URLSearchParams({name:file.name, folder:destination.folder, root:destination.root});
      const uploaded = await uploadFile(path + '/upload?' + query, file, setUploadProgress);
      if (uploaded?.immediatelySearchable === false)
        setUploadWarning(label('파일은 업로드됐지만 검색 반영이 지연될 수 있습니다.', 'The file was uploaded. It may take time to appear in search.'));
      notify({message:label('1개 파일을 업로드했습니다.', 'Uploaded 1 file.')});
      setRevision(n => n + 1);
    } catch (failure) {
      setUploadFailure({file, target:destination.label, destination, message:(failure as Error).message});
    } finally {
      uploadLock.current = false;
      setUploadBusy(false);
      setBusy(false);
    }
  }
  return (
    <div>
      <div className="personal-folder-bar">
        <button type="button" disabled={busy} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />{label('연결 관리로 돌아가기', 'Back to connections')}
        </button>
        <h2>{result?.current.name || connectionName(connection)}</h2>
        <div className="personal-actions">
          {result?.parentId && <button type="button" disabled={busy || loading} onClick={() => setFolder(result.parentId ?? undefined)}>
            {label('상위 폴더', 'Parent folder')}
          </button>}
          {selecting && result && (
            <button type="button" className="primary" disabled={busy || loading} onClick={() => void run(async () => {
              const updated = await post(path + '/root', { folder: result.current.id });
              onChange(updated);
              setRootId(result.current.id);
              setFolder(undefined);
              setAdding(false);
            })}>{label('이 폴더 연결', 'Connect this folder')}</button>
          )}
          {selecting && root && (
            <button type="button" disabled={busy} onClick={() => { setFolder(undefined); setAdding(false); }}>
              {label('취소', 'Cancel')}
            </button>
          )}
          {!selecting && result && (
            <label className="personal-upload">
              <Upload size={16} aria-hidden />
              {label('파일 업로드', 'Upload file')}
              <input type="file" disabled={busy || loading} onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file || !selectedId) return;
                const destination = [root.name, ...(root.id===result.current.id ? [] : [result.current.name])].join(' / ');
                void upload(file,{folder:result.current.id,root:selectedId,label:'OneDrive / ' + destination});
              }} />
            </label>
          )}
        </div>
      </div>
      {!selecting && root && (
        <div className="personal-root-controls personal-actions">
          {roots.length > 1 && (
            <label>
              {label('연결된 폴더', 'Connected folder')}
              <select value={root.id} disabled={busy} onChange={event => { setRootId(event.target.value); setFolder(undefined); }}>
                {roots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          )}
          <button type="button" disabled={busy} onClick={() => { setFolder(undefined); setAdding(true); }}>
            <Plus size={16} aria-hidden />{label('폴더 추가', 'Add folder')}
          </button>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            onChange(await api(path + '/root?' + new URLSearchParams({ root: root.id }), { method: 'DELETE' }));
            setRootId(undefined);
            setFolder(undefined);
          })}>{label('이 폴더 연결 해제', 'Disconnect this folder')}</button>
        </div>
      )}
      {selecting && <p className="personal-muted">{label('이 폴더와 하위 항목을 Cibo Drive에서 사용할 수 있습니다.', 'Cibo Drive can access this folder and its descendants.')}</p>}
      {error && <p role="alert">{error}</p>}
      {uploadWarning && <p role="status">{uploadWarning}</p>}
      {loading && <ContentSkeleton label={label('폴더를 불러오는 중…', 'Loading folder…')}/>}
      <UploadFeedback failure={uploadFailure} progress={uploadProgress} busy={uploadBusy}
        retry={()=>{if(uploadFailure) void upload(uploadFailure.file, uploadFailure.destination);}}
        dismiss={()=>setUploadFailure(null)} />
      {busy && !uploadBusy && <p role="status">{label('OneDrive 요청을 처리하는 중…', 'Working with OneDrive…')}</p>}
      {result && !result.entries.length && <p>{label('표시할 항목이 없습니다.', 'No items to display.')}</p>}
      {result && (
        <div className={inspected ? 'personal-file-layout with-details' : 'personal-file-layout'}>
          <ul className="personal-list">
            {result.entries.map((entry) => (
              <li key={entry.id} className={inspected?.id === entry.id ? 'personal-file-selected' : undefined}>
                {entry.folder ? <span className="personal-provider-icon"><Folder size={19} aria-hidden /></span>
                  : <PersonalThumbnail key={selectedId + entry.id}
                      url={fileUrl(path, selectedId!, entry.id, 'thumbnail')} />}
                <button className="personal-item-link" type="button" disabled={busy || loading}
                  aria-pressed={entry.folder ? undefined : inspected?.id === entry.id}
                  onClick={() => entry.folder ? setFolder(entry.id) : setSelectedFile(entry.id)}>{entry.name}</button>
                {entry.size != null && !entry.folder && <small className="personal-muted">{fileSize(entry.size)}</small>}
              </li>
            ))}
          </ul>
          {inspected && selectedId && <PersonalFileDetails key={selectedId + inspected.id} entry={inspected}
            path={path} root={selectedId} onClose={() => setSelectedFile(undefined)} />}
        </div>
      )}
      {result?.cursor && (
        <button type="button" disabled={busy || loading} onClick={() => void run(async () => {
          const query = new URLSearchParams({ folder: result.current.id, cursor: result.cursor! });
          if (selecting) query.set('select', '1');
          else if (selectedId) query.set('root', selectedId);
          const next: FolderPage = await api(path + '/folder?' + query);
          setResult({ ...next, entries: [...new Map([...result.entries, ...next.entries].map((entry) => [entry.id, entry])).values()] });
        })}>{label('더 불러오기', 'Load more')}</button>
      )}
    </div>
  );
}

function fileUrl(path: string, root: string, item: string, operation: 'open' | 'thumbnail' | 'preview', medium = false) {
  const query = new URLSearchParams({ root, item });
  if (medium) query.set('size', 'medium');
  return '/api/' + path + '/' + operation + '?' + query;
}

function PersonalThumbnail({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="personal-provider-icon personal-thumb">
      {failed ? <File size={21} aria-hidden />
        : <img src={url} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
    </span>
  );
}

function PersonalFileDetails({ entry, path, root, onClose, location }: {
  entry: Pick<Entry, 'id'|'name'|'preview'> & Partial<Pick<Entry, 'size'|'mimeType'|'createdAt'|'modifiedAt'>>;
  path: string; root: string; onClose: () => void; location?: string;
}) {
  const { label } = useDriveLocale();
  const [failed, setFailed] = useState(false);
  const preview = fileUrl(path, root, entry.id, 'preview');
  const thumbnail = fileUrl(path, root, entry.id, 'thumbnail', true);
  const date = (value: string) => new Date(value).toLocaleString(label('ko-KR', 'en-US'));
  const fileType = entry.name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? entry.mimeType;
  return (
    <aside className="personal-file-details" aria-labelledby="personal-file-details-title">
      <header>
        <h2 id="personal-file-details-title">{label('파일 정보', 'File details')}</h2>
        <button type="button" onClick={onClose} aria-label={label('파일 정보 닫기', 'Close file details')}>
          <X size={18} aria-hidden />
        </button>
      </header>
      <div className="personal-file-preview">
        {entry.preview === 'pdf' ? <iframe title={label('PDF 미리보기', 'PDF preview')} src={preview} loading="lazy" />
          : entry.preview === 'image' && !failed
            ? <img src={preview} alt={entry.name} decoding="async" onError={() => setFailed(true)} />
            : <PersonalThumbnail url={thumbnail} />}
      </div>
      <h3>{entry.name}</h3>
      <dl>
        {fileType && <><dt>{label('형식', 'Type')}</dt><dd>{fileType}</dd></>}
        {entry.size != null && <><dt>{label('크기', 'Size')}</dt><dd>{fileSize(entry.size)}</dd></>}
        {location && <><dt>{label('위치','Location')}</dt><dd>{location}</dd></>}
        {entry.createdAt && <><dt>{label('생성일', 'Created')}</dt><dd>{date(entry.createdAt)}</dd></>}
        {entry.modifiedAt && <><dt>{label('수정일', 'Modified')}</dt><dd>{date(entry.modifiedAt)}</dd></>}
      </dl>
      <a className="personal-item-link" href={fileUrl(path, root, entry.id, 'open')} target="_blank" rel="noreferrer">
        {label('OneDrive에서 원문 열기', 'Open original in OneDrive')}<ArrowUpRight size={14} aria-hidden />
      </a>
    </aside>
  );
}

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
  return <aside className="personal-file-details" aria-label={label('파일 정보','File details')}>
    <header>
      <h2>{label('파일 정보','File details')}</h2>
      <button type="button" onClick={onClose} aria-label={label('파일 정보 닫기','Close file details')}><X size={18} aria-hidden /></button>
    </header>
    <div className="personal-file-preview">
      {extension === 'pdf'
        ? <iframe title={label('PDF 미리보기','PDF preview')} src={original + '/preview'} loading="lazy" />
        : <PersonalThumbnail url={original + '/thumbnail'} />}
    </div>
    <h3>{hit.name}</h3>
    <FileInformation file={hit} />
    <div className="search-file-actions">
      <a className="personal-item-link" href={viewer} target="_blank" rel="noreferrer">
        {reader ? label('전용 뷰어에서 열기','Open document viewer') : label('미리보기 열기','Open preview')}
        <ArrowUpRight size={14} aria-hidden />
      </a>
      <a className="personal-item-link" href={original}>{label('원본 다운로드','Download original')}</a>
    </div>
  </aside>;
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

function StorageSearch() {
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
        <label>
          <Search size={18} aria-hidden />
          <input aria-label={label('통합 검색어', 'Search across storage')} placeholder={label('팀 저장소와 개인 드라이브 검색', 'Search team and personal drives')}
            value={question} maxLength={200} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy || !question.trim()}>{label('검색', 'Search')}</button>
      </form>
      {busy && <p role="status">{result?.results.some(hit=>!hit.href.startsWith('/api/personal-drives/')) &&
        !result.results.some(hit=>hit.href.startsWith('/api/personal-drives/'))
        ? label('팀 문서 결과 표시됨 · 개인 드라이브 확인 중', 'Team results shown · checking personal drives')
        : label('저장소를 검색하는 중…', 'Searching storage…')}</p>}
      {error && <p role="alert">{error}</p>}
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
              <span className="personal-provider-icon"><File size={19} aria-hidden /></span>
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
