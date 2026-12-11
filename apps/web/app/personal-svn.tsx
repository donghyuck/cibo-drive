import { useEffect, useState, type FormEvent } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';
import { ContentSkeleton } from './content-skeleton';
import { LoadingStatus } from './loading-status';

type Connection = { id: string; address: string; username: string };
type Revision = { revision: string; author: string; date: string; message: string };
type Catalog = { configured: boolean; setup: 'key' | 'paths' | null; connections: Connection[] };
const endpoint = 'personal-svn';

function SvnLogo() {
  return <span className="mail-provider-logo" aria-hidden="true">
    <img src="/providers/subversion.svg" alt="" width={28} height={24} />
  </span>;
}

export function PersonalSvn({ active, tab, onConnected }: {
  active: boolean;
  tab: 'browse' | 'connected';
  onConnected: () => void;
}) {
  const { label } = useDriveLocale();
  const [catalog, setCatalog] = useState<Catalog>();
  const [reload, setReload] = useState(0);
  const [editing, setEditing] = useState(false);
  const [tested, setTested] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [disconnect, setDisconnect] = useState<string>();
  const [history, setHistory] = useState<{ id: string; revisions: Revision[] }>();

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    api(endpoint, { signal: controller.signal }).then((updated: Catalog) => {
      if (!controller.signal.aborted) setCatalog(updated);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [active, reload]);

  async function run(status: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(status);
    setNotice('');
    setError('');
    try { await work(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(undefined); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const save = button?.value === 'save';
    if (save && !tested) return;
    const data = Object.fromEntries(new FormData(form));
    if (!save) {
      setTested(false);
      void run(label('SVN 연결을 시험하는 중…', 'Testing the SVN connection…'), async () => {
        await post(endpoint + '/test', data);
        setTested(true);
        setNotice(label('지정한 경로에서 변경 이력을 읽을 수 있습니다.', 'The selected path supports reading revision history.'));
      });
      return;
    }
    void run(label('SVN 연결을 저장하는 중…', 'Saving the SVN connection…'), async () => {
      const connection: Connection = await post(endpoint, data);
      setCatalog((current) => current && { ...current, connections: [...current.connections, connection] });
      form.reset();
      setEditing(false);
      setTested(false);
      setNotice(label('SVN 연결을 저장했습니다.', 'SVN connection saved.'));
      onConnected();
    });
  }

  function showHistory(id: string) {
    setHistory(undefined);
    void run(label('최근 변경 이력을 불러오는 중…', 'Loading recent revisions…'), async () => {
      const { revisions } = await post(endpoint + '/' + id + '/history', {});
      setHistory({ id, revisions });
    });
  }

  function remove(id: string) {
    void run(label('SVN 연결을 해제하는 중…', 'Disconnecting SVN…'), async () => {
      await api(endpoint + '/' + id, { method: 'DELETE' });
      setCatalog((current) => current && { ...current, connections: current.connections.filter((item) => item.id !== id) });
      setDisconnect(undefined);
      setHistory((current) => current?.id === id ? undefined : current);
      setNotice(label('SVN 연결을 해제했습니다.', 'SVN connection removed.'));
    });
  }

  return <section aria-label="Apache Subversion" className="personal-svn">
    <header><h2>{tab === 'browse' ? label('버전 관리', 'Version control') : label('연결된 버전 관리', 'Connected version control')}</h2></header>
    {busy ? <LoadingStatus>{busy}</LoadingStatus> : notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!catalog && !error && <ContentSkeleton layout="plugins" label={label('SVN 연결을 불러오는 중…', 'Loading SVN connections…')} />}
    {tab === 'browse' && catalog && <article className="plugin-card">
      <SvnLogo />
      <div><strong>Apache Subversion (SVN)</strong>
        <p>{label('지정한 경로의 최근 변경 이력을 읽기 전용으로 조회합니다.', 'Read recent revisions for a selected path.')}</p></div>
      <div className="plugin-actions">
        {catalog.configured
          ? <button type="button" disabled={!!busy || editing} onClick={() => setEditing(true)}>{label('SVN 연결', 'Connect SVN')}</button>
          : <>
            <span className="personal-muted">{catalog.setup === 'key'
              ? label('서버 암호화 키 설정 필요', 'Server encryption key required')
              : label('관리자 허용 경로 등록 필요', 'Administrator must add an allowed path')}</span>
            <button type="button" onClick={() => { setError(''); setReload((n) => n + 1); }}>{label('상태 새로고침', 'Refresh status')}</button>
          </>}
      </div>
    </article>}
    {tab === 'browse' && editing && catalog?.configured && <form className="personal-mail-form svn-connection-form" onSubmit={submit} onChange={() => {
      setTested(false);
      setNotice('');
      setError('');
    }}>
      <h3>{label('SVN 연결', 'Connect SVN')}</h3>
      <p>{label('조회할 폴더의 HTTPS 주소를 입력하세요. 인증이 필요한 저장소에는 읽기 전용 계정을 사용하세요.', 'Enter the folder’s HTTPS address. Use a read-only account if the repository requires authentication.')}</p>
      <fieldset disabled={!!busy}>
        <label>{label('SVN 저장소 경로', 'SVN repository path')}
          <input name="address" type="url" placeholder="https://svn.example.com/repository/project" required maxLength={2048} />
        </label>
        <label>{label('SVN 계정', 'SVN username')}
          <input name="username" autoComplete="off" maxLength={254} />
        </label>
        <label>{label('SVN 비밀번호', 'SVN password')}
          <input name="password" type="password" autoComplete="new-password" maxLength={512} />
        </label>
        <div className="svn-form-actions">
          <button type="submit" value="test">{label('읽기 전용 연결 테스트', 'Test read-only connection')}</button>
          <button type="submit" value="save" disabled={!tested}>{label('연결 저장', 'Save connection')}</button>
          <button type="button" onClick={() => {
            setEditing(false);
            setTested(false);
            setNotice('');
            setError('');
          }}>{label('취소', 'Cancel')}</button>
        </div>
      </fieldset>
    </form>}
    {tab === 'connected' && catalog && !catalog.connections.length && <p>{label('연결된 SVN 경로가 없습니다.', 'No SVN paths connected.')}</p>}
    {tab === 'connected' && catalog?.connections.map((item) => <article className="plugin-card" key={item.id}>
      <SvnLogo />
      <div><strong>Apache Subversion (SVN)</strong><p>{item.address}</p><p>{item.username || label('공개 저장소', 'Public repository')}</p></div>
      <div className="plugin-actions">
        {disconnect === item.id ? <>
          <button type="button" disabled={!!busy} onClick={() => remove(item.id)}>{label('해제 확인', 'Confirm disconnect')}</button>
          <button type="button" disabled={!!busy} onClick={() => setDisconnect(undefined)}>{label('취소', 'Cancel')}</button>
        </> : <>
          <button type="button" disabled={!!busy || !catalog.configured} onClick={() => showHistory(item.id)}>{label('최근 변경 이력', 'Recent revisions')}</button>
          <button type="button" disabled={!!busy} onClick={() => setDisconnect(item.id)}>{label('연결 해제', 'Disconnect')}</button>
        </>}
      </div>
      {history?.id === item.id && <section className="svn-history" aria-label={label('최근 변경 이력', 'Recent revisions')}>
        {history.revisions.length ? <ol>{history.revisions.map((row) => <li key={row.revision}>
          <strong>r{row.revision}</strong>{row.author && <span> · {row.author}</span>}
          {row.date && <time dateTime={row.date}> · {new Date(row.date).toLocaleString(label('ko-KR', 'en-US'))}</time>}
          {row.message && <p>{row.message}</p>}
        </li>)}</ol> : <p>{label('이 경로에서 조회할 변경 이력이 없습니다.', 'No revisions were found for this path.')}</p>}
      </section>}
    </article>)}
  </section>;
}
