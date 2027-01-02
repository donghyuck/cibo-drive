import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useContext, useEffect, useState, type FormEvent } from 'react';
import { api, post } from '../../shared/api/drive-api';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { OperationNoticeContext } from '../workspace/operation-toast';
import { PluginBrowseActions, PluginConnectDialog, PluginConnectionRow, PluginDirectoryEmpty } from '../workspace/plugin-directory';
import { LoadingStatus } from '../workspace/loading-status';

type Connection = { id: string; address: string; username: string };
type Revision = { revision: string; author: string; date: string; message: string };
type Catalog = { configured: boolean; connections: Connection[] };
const endpoint = 'personal-svn';

function SvnLogo() {
  return <span className="mail-provider-logo" aria-hidden="true">
    <img src="/providers/subversion.svg" alt="" width={28} height={24} />
  </span>;
}

export function PersonalSvn({ active, tab, onConnected, onBrowse, onManage, settingsId, onSettingsBack }: {
  active: boolean;
  tab: 'browse' | 'connected';
  onConnected: () => void;
  onBrowse: () => void;
  onManage: (id?: string) => void;
  settingsId?: string;
  onSettingsBack: () => void;
}) {
  const { label } = useDriveLocale();
  const notify = useContext(OperationNoticeContext);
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
      notify({ message: label('SVN 연결을 저장했습니다.', 'SVN connection saved.') });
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

  async function removeConnection(id: string) {
    await api(endpoint + '/' + id, { method: 'DELETE' });
    setCatalog((current) => current && { ...current, connections: current.connections.filter((item) => item.id !== id) });
    setDisconnect(undefined);
    setHistory((current) => current?.id === id ? undefined : current);
    if (settingsId === id) onSettingsBack();
  }

  function remove(id: string) {
    void run(label('SVN 연결을 삭제하는 중…', 'Removing SVN connection…'), async () => {
      await removeConnection(id);
      notify({ message: label('SVN 연결을 삭제했습니다.', 'SVN connection removed.') });
    });
  }

  function closeForm() {
    setEditing(false);
    setTested(false);
    setNotice('');
    setError('');
  }

  return <section aria-label="Apache Subversion" className="personal-svn plugin-directory-group">
    {!editing && (busy ? <LoadingStatus>{busy}</LoadingStatus> : notice && <p role="status"><UiMessage text={notice}/></p>)}
    {error && !editing && <p role="alert"><UiMessage text={error}/></p>}
    {!catalog && !error && <ContentSkeleton layout="plugins" label={label('SVN 연결을 불러오는 중…', 'Loading SVN connections…')} />}
    {tab === 'browse' && catalog && <article className="plugin-card">
      <SvnLogo />
      <div><strong>Apache Subversion (SVN)</strong>
        <p>{label('지정한 저장소 경로의 최근 변경 이력을 읽기 전용으로 조회합니다.', 'Read recent revisions for the selected repository path.')}</p></div>
      <div className="plugin-actions">
        {catalog.configured || catalog.connections.length
          ? <PluginBrowseActions name="SVN" disabled={!!busy || editing} connectAnother
              onManage={catalog.connections.length ? () => onManage(catalog.connections.length === 1 ? catalog.connections[0]?.id : undefined) : undefined}
              onConnect={catalog.configured ? () => { closeForm(); setEditing(true); } : undefined}
              removals={catalog.connections.map((item) => ({
                id: item.id, name: item.address, remove: () => removeConnection(item.id),
              }))} />
          : <>
            <span className="personal-muted">{label('서버 암호화 키 설정 필요', 'Server encryption key required')}</span>
            <button type="button" onClick={() => { setError(''); setReload((n) => n + 1); }}>{label('상태 새로고침', 'Refresh status')}</button>
          </>}
      </div>
    </article>}
    {tab === 'browse' && editing && catalog?.configured && <PluginConnectDialog title="Apache Subversion (SVN)"
      icon={<SvnLogo />} busy={!!busy} onClose={closeForm}>
      <form className="personal-mail-form svn-connection-form" onSubmit={submit} onChange={() => {
      setTested(false);
      setNotice('');
      setError('');
    }}>
      {busy ? <LoadingStatus>{busy}</LoadingStatus> : notice && <p role="status"><UiMessage text={notice}/></p>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <p>{label('저장소 경로가 포함된 HTTPS 서버 주소를 입력하세요. 인증이 필요한 저장소에는 본인의 읽기 전용 계정을 사용하세요.', 'Enter the HTTPS server URL including the repository path. Use your own read-only account if authentication is required.')}</p>
      <ol className="connection-howto"><li>{label('팀의 SVN 관리자 또는 기존 SVN 클라이언트에서 리포지토리 HTTPS 주소와 경로를 확인하세요.','Get the repository HTTPS URL and path from your SVN administrator or existing client.')}</li><li>{label('저장소 열람에 사용하는 본인 SVN 계정과 비밀번호를 입력하세요. 공개 저장소라면 비워 둘 수 있습니다.','Enter your SVN credentials for read access; leave blank for public repositories.')}</li><li>{label('읽기 전용 연결 테스트로 확인한 뒤 저장하세요.','Test the read-only connection, then save it.')}</li></ol>
      <fieldset disabled={!!busy}>
        <label>{label('SVN 서버 주소', 'SVN server URL')}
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
          <button type="submit" value="save" className="plugin-connect-primary" disabled={!tested}>{label('연결 저장', 'Save connection')}</button>
          <button type="button" onClick={closeForm}>{label('취소', 'Cancel')}</button>
        </div>
      </fieldset>
    </form></PluginConnectDialog>}
    {tab === 'connected' && catalog && !catalog.connections.length && <PluginDirectoryEmpty
      message={label('연결된 SVN 저장소가 없습니다.', 'No SVN repositories connected.')}
      action={label('SVN 찾아보기', 'Browse SVN')} onAction={onBrowse} />}
    {tab === 'connected' && catalog?.connections.filter((item) => !settingsId || item.id === settingsId).map((item) =>
      !settingsId ? <PluginConnectionRow key={item.id} name="Apache Subversion (SVN)" detail={item.address}
        icon={<SvnLogo />} onSettings={() => onManage(item.id)}/>
      : <article className="plugin-card plugin-settings-card" key={item.id}>
      <SvnLogo />
      <div><h2>Apache Subversion (SVN)</h2><p>{item.address}</p><p>{item.username || label('공개 저장소', 'Public repository')}</p></div>
      <div className="plugin-actions">
        {disconnect === item.id ? <>
          <button type="button" disabled={!!busy} data-remove onClick={() => remove(item.id)}>{label('삭제 확인', 'Confirm removal')}</button>
          <button type="button" disabled={!!busy} onClick={() => setDisconnect(undefined)}>{label('취소', 'Cancel')}</button>
        </> : <>
          <button type="button" disabled={!!busy || !catalog.configured} onClick={() => showHistory(item.id)}>{label('최근 변경 이력', 'Recent revisions')}</button>
          <button type="button" disabled={!!busy} data-remove onClick={() => setDisconnect(item.id)}>{label('삭제', 'Remove connection')}</button>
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
