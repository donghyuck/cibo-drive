import { ChevronDown, Database, KeyRound, Pencil, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';

type Store = {
  id: number;
  name: string;
  provider: string | null;
  region: string | null;
  bucket: string | null;
  state: string;
  testedAt: string | null;
  writesPaused: boolean;
};
type Embedding = {
  model: string | null;
  provider: string;
  dimensions: number;
  configured: boolean;
  editable: boolean;
};
export type StorageRoot = {
  id: string;
  storageId: number;
  name: string;
  folderName: string;
  provider: string | null;
};

function CredentialsFields() {
  return (
    <>
      <label>
        Access Key ID
        <input
          name="accessKeyId"
          type="password"
          autoComplete="new-password"
          required
          maxLength={512}
        />
      </label>
      <label>
        Secret Access Key
        <input
          name="secretAccessKey"
          type="password"
          autoComplete="new-password"
          required
          maxLength={2048}
        />
      </label>
    </>
  );
}

export function StorageSettings({
  onRootsChanged,
}: {
  onRootsChanged: () => Promise<void>;
}) {
  const { label, language } = useDriveLocale();
  const [stores, setStores] = useState<Store[]>([]);
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState('oci');
  const [adding, setAdding] = useState(false);
  const [managedId, setManagedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{
    id: number;
    field: 'name' | 'credentials';
  } | null>(null);
  const date = new Intl.DateTimeFormat(language === 'ko' ? 'ko-KR' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const load = async () => setStores(await api('admin/storage'));
  const test = (id: number) =>
    action(
      async () => {
        await post('admin/storage/' + id + '/test', {});
      },
      label('연결 시험을 통과했습니다.', 'Connection test passed.'),
    );
  useEffect(() => {
    const controller = new AbortController();
    api('admin/storage', { signal: controller.signal })
      .then(setStores)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function action(work: () => Promise<void>, success: string) {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      await work();
      await load();
      setNotice(success);
    } catch (e) {
      setError((e as Error).message);
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void action(
      async () => {
        await post('admin/storage', values);
        setAdding(false);
        setProvider('oci');
      },
      label(
        '저장소를 등록했습니다. 연결을 시험하세요.',
        'Storage registered. Test the connection.',
      ),
    );
  }

  function edit(
    event: FormEvent<HTMLFormElement>,
    id: number,
    field: 'name' | 'credentials',
  ) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void action(
      async () => {
        await post('admin/storage/' + id + '/' + field, values);
        setEditing(null);
        if (field === 'name') await onRootsChanged();
      },
      field === 'name'
        ? label('저장소 이름을 변경했습니다.', 'Storage name updated.')
        : label(
            '검증한 새 키를 적용했습니다.',
            'Verified credentials applied.',
          ),
    );
  }

  return (
    <section
      className="admin storage-settings storage-connections"
      aria-labelledby="storage-settings-title"
      aria-busy={loading}
    >
      <h2 id="storage-settings-title">
        {label('저장소 연결', 'Storage connections')}
      </h2>
      <header className="storage-panel-header">
        <h3>{label('등록된 저장소', 'Registered storage')}</h3>
        <button
          className="primary"
          type="button"
          aria-expanded={adding}
          aria-controls="storage-add"
          disabled={busy || loading}
          onClick={() => {
            setAdding((value) => !value);
            setEditing(null);
            setManagedId(null);
          }}
        >
          <Plus size={17} aria-hidden />
          {label('저장소 추가', 'Add storage')}
        </button>
      </header>
      {notice && (
        <p className="storage-feedback" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="storage-feedback" role="alert">
          {error}
        </p>
      )}
      {loading && (
        <p role="status">
          {label('저장소를 불러오는 중…', 'Loading storage…')}
        </p>
      )}
      {!loading && !stores.length && !error && (
        <p className="storage-empty">
          {label('등록된 저장소가 없습니다.', 'No storage connections yet.')}
        </p>
      )}
      <div id="storage-add" hidden={!adding}>
        {adding && (
          <form className="storage-form storage-add-form" onSubmit={register}>
            <label>
              {label('표시 이름', 'Display name')}
              <input name="displayName" autoFocus required maxLength={100} />
            </label>
            <label>
              {label('사업자', 'Provider')}
              <select
                name="provider"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
              >
                <option value="oci">OCI</option>
                <option value="naver">NAVER Cloud</option>
              </select>
            </label>
            {provider === 'oci' ? (
              <>
                <label>
                  {label('OCI 리전', 'OCI region')}
                  <input name="region" placeholder="ap-seoul-1" required />
                </label>
                <label>
                  {label('OCI 네임스페이스', 'OCI namespace')}
                  <input name="namespace" required />
                </label>
              </>
            ) : (
              <label>
                {label('NAVER 리전', 'NAVER region')}
                <select name="region">
                  {[
                    'kr-standard',
                    'us-standard',
                    'sg-standard',
                    'jp-standard',
                    'de-standard',
                  ].map((region) => (
                    <option key={region}>{region}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {label('버킷 이름', 'Bucket name')}
              <input name="bucket" required />
            </label>
            <CredentialsFields />
            <div className="storage-form-actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => setAdding(false)}
              >
                {label('취소', 'Cancel')}
              </button>
              <button className="primary" disabled={busy}>
                {label('저장소 등록', 'Register storage')}
              </button>
            </div>
          </form>
        )}
      </div>
      <div className="storage-list">
        {stores.map((row) => {
          const active = row.id === 1 || row.state === 'active';
          const verified = row.state === 'verified';
          const status = row.writesPaused
            ? 'paused'
            : active
              ? 'active'
              : verified
                ? 'verified'
                : 'registered';
          const editingName =
            editing?.id === row.id && editing.field === 'name';
          const editingKeys =
            editing?.id === row.id && editing.field === 'credentials';
          const providerName =
            row.provider === 'naver'
              ? 'NAVER Cloud'
              : row.provider === 'oci'
                ? 'Oracle Cloud Infrastructure'
                : 'S3';
          return (
            <article
              className="storage-entry"
              key={row.id}
              aria-labelledby={'storage-name-' + row.id}
            >
              <div className="storage-row">
                <div className="storage-row-heading">
                  <Database
                    className="storage-row-icon"
                    size={21}
                    aria-hidden
                  />
                  <div className="storage-row-identity">
                    <h3 id={'storage-name-' + row.id}>{row.name}</h3>
                    <small>{providerName}</small>
                  </div>
                  <span className="storage-badge" data-state={status}>
                    {status === 'paused'
                      ? label('쓰기 중지', 'Writes paused')
                      : active
                        ? label('활성 루트', 'Active root')
                        : verified
                          ? label('시험 통과', 'Verified')
                          : label('등록됨', 'Registered')}
                  </span>
                </div>
                <div className="storage-actions">
                  {!active && (
                    <button
                      type="button"
                      disabled={busy}
                      className={verified ? undefined : 'primary'}
                      onClick={() => void test(row.id)}
                    >
                      {label('연결 시험', 'Test connection')}
                    </button>
                  )}
                  {!active && (
                    <button
                      className={verified ? 'primary' : undefined}
                      type="button"
                      disabled={busy || !verified}
                      onClick={() =>
                        void action(
                          async () => {
                            await post(
                              'admin/storage/' + row.id + '/activate',
                              {},
                            );
                            await onRootsChanged();
                          },
                          label('루트를 활성화했습니다.', 'Root activated.'),
                        )
                      }
                    >
                      {label('루트 활성화', 'Activate root')}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-expanded={editingName}
                    onClick={() => {
                      setAdding(false);
                      setEditing(
                        editingName ? null : { id: row.id, field: 'name' },
                      );
                    }}
                  >
                    <Pencil size={15} aria-hidden />
                    {label('이름 변경', 'Rename')}
                  </button>
                  <button
                    type="button"
                    className="storage-disclosure"
                    aria-expanded={managedId === row.id}
                    aria-controls={'storage-management-' + row.id}
                    onClick={() => {
                      setManagedId(managedId === row.id ? null : row.id);
                      setEditing(null);
                    }}
                  >
                    {label('연결 관리', 'Manage connection')}
                    <ChevronDown size={16} aria-hidden />
                  </button>
                </div>
              </div>
              {editingName && (
                <form
                  className="storage-form storage-edit-form"
                  onSubmit={(e) => edit(e, row.id, 'name')}
                >
                  <label>
                    {label('새 저장소 이름', 'New storage name')}
                    <input
                      name="displayName"
                      defaultValue={row.name}
                      onFocus={(event) => event.currentTarget.select()}
                      maxLength={100}
                      required
                      autoFocus
                    />
                  </label>
                  <div className="storage-form-actions">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(null)}
                    >
                      {label('취소', 'Cancel')}
                    </button>
                    <button className="primary" disabled={busy}>
                      {label('이름 저장', 'Save name')}
                    </button>
                  </div>
                </form>
              )}
              <div
                className="storage-management"
                id={'storage-management-' + row.id}
                hidden={managedId !== row.id}
              >
                <dl className="storage-details">
                  <div>
                    <dt>{label('버킷', 'Bucket')}</dt>
                    <dd>{row.bucket || '—'}</dd>
                  </div>
                  <div>
                    <dt>{label('리전', 'Region')}</dt>
                    <dd>{row.region || '—'}</dd>
                  </div>
                  <div>
                    <dt>{label('최근 연결 시험', 'Last connection test')}</dt>
                    <dd>
                      {row.testedAt
                        ? date.format(new Date(row.testedAt))
                        : label('시험 기록 없음', 'No test recorded')}
                    </dd>
                  </div>
                </dl>
                <div className="storage-actions storage-management-actions">
                  {active && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void test(row.id)}
                    >
                      {label('연결 시험', 'Test connection')}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-expanded={editingKeys}
                    onClick={() => {
                      setAdding(false);
                      setEditing(
                        editingKeys
                          ? null
                          : { id: row.id, field: 'credentials' },
                      );
                    }}
                  >
                    <KeyRound size={15} aria-hidden />
                    {label('인증 키 교체', 'Rotate credentials')}
                  </button>
                  {active && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void action(
                          async () => {
                            await post(
                              'admin/storage/' + row.id + '/write-state',
                              { paused: !row.writesPaused },
                            );
                          },
                          row.writesPaused
                            ? label(
                                '파일 쓰기를 재개했습니다.',
                                'File writes resumed.',
                              )
                            : label(
                                '파일 쓰기를 중지했습니다.',
                                'File writes paused.',
                              ),
                        )
                      }
                    >
                      {row.writesPaused
                        ? label('파일 쓰기 재개', 'Resume file writes')
                        : label('파일 쓰기 중지', 'Pause file writes')}
                    </button>
                  )}
                </div>
                {editingKeys && (
                  <form
                    className="storage-form storage-edit-form"
                    onSubmit={(e) => edit(e, row.id, 'credentials')}
                  >
                    <CredentialsFields />
                    <div className="storage-form-actions">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setEditing(null)}
                      >
                        {label('취소', 'Cancel')}
                      </button>
                      <button className="primary" disabled={busy}>
                        {label(
                          '새 키 시험 및 적용',
                          'Test and apply credentials',
                        )}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

export function EmbeddingKeySettings() {
  const { label } = useDriveLocale();
  const [info, setInfo] = useState<Embedding | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    void api('admin/embedding-key')
      .then(setInfo)
      .catch((e) => setMessage(e.message));
  }, []);
  return (
    <section className="admin storage-settings">
      <h2>{label('임베딩 API 키', 'Embedding API key')}</h2>
      {info?.model && (
        <p>
          {info.provider} · {info.model} · {info.dimensions.toLocaleString()}{' '}
          {label('차원', 'dimensions')}
        </p>
      )}
      {info?.editable && (
        <form
          className="storage-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            setBusy(true);
            setMessage('');
            try {
              await post('admin/embedding-key', {
                key: new FormData(form).get('key'),
              });
              form.reset();
              setInfo({ ...info, configured: true });
              setMessage(
                label(
                  '새 키를 검증하고 적용했습니다.',
                  'New key verified and applied.',
                ),
              );
            } catch (err) {
              setMessage((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            {label('새 API 키', 'New API key')}
            <input
              type="password"
              name="key"
              autoComplete="new-password"
              required
              maxLength={2048}
            />
          </label>
          <button disabled={busy}>
            {info.configured
              ? label('검증 후 키 교체', 'Verify and rotate key')
              : label('검증 후 키 등록', 'Verify and register key')}
          </button>
        </form>
      )}
      {info && !info.editable && (
        <p>
          {label(
            '서버에서 text-embedding-3-small과 1,536차원을 설정하면 키를 관리할 수 있습니다.',
            'Configure text-embedding-3-small with 1,536 dimensions on the server to manage keys.',
          )}
        </p>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
