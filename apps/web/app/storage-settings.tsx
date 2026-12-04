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
  provider: string | null;
};

export function StorageSettings({
  onActivated,
}: {
  onActivated: () => Promise<void>;
}) {
  const { label } = useDriveLocale();
  const [stores, setStores] = useState<Store[]>([]),
    [provider, setProvider] = useState('oci');
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [rotating, setRotating] = useState<number | null>(null);
  const load = async () => setStores(await api('admin/storage'));
  useEffect(() => {
    const controller = new AbortController();
    api('admin/storage', { signal: controller.signal })
      .then(setStores)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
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
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    void action(
      async () => {
        await post('admin/storage', values);
        form.reset();
        setProvider('oci');
      },
      label(
        '저장소를 등록했습니다. 연결을 시험하세요.',
        'Storage registered. Test the connection.',
      ),
    );
  }
  function credentials() {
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
  return (
    <section className="admin storage-settings">
      <h2>{label('저장소 연결', 'Storage connections')}</h2>
      {stores.map((row) => (
        <article key={row.id}>
          <h3>{row.name}</h3>
          <p>
            {[
              row.provider === 'naver'
                ? 'NAVER Cloud'
                : row.provider === 'oci'
                  ? 'OCI'
                  : 'S3',
              row.region,
              row.bucket,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <p>
            {row.id === 1 || row.state === 'active'
              ? label('활성 루트', 'Active root')
              : row.state === 'verified'
                ? label('시험 통과', 'Verified')
                : label('등록됨', 'Registered')}
            {row.testedAt && ' · ' + new Date(row.testedAt).toLocaleString()}
          </p>
          {row.writesPaused && (
            <p>
              {label(
                '파일 쓰기 중지 · 기존 파일 열람 가능',
                'Writes paused · Existing files readable',
              )}
            </p>
          )}
          <div className="storage-actions">
            {(row.id === 1 || row.state === 'active') && (
              <button
                disabled={busy}
                onClick={() =>
                  void action(
                    async () => {
                      await post('admin/storage/' + row.id + '/write-state', {
                        paused: !row.writesPaused,
                      });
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
            <button
              disabled={busy}
              onClick={() =>
                void action(
                  async () => {
                    await post('admin/storage/' + row.id + '/test', {});
                  },
                  label('연결 시험을 통과했습니다.', 'Connection test passed.'),
                )
              }
            >
              {label('연결 시험', 'Test connection')}
            </button>
            {row.id !== 1 && row.state !== 'active' && (
              <button
                disabled={busy || row.state !== 'verified'}
                onClick={() =>
                  void action(
                    async () => {
                      await post('admin/storage/' + row.id + '/activate', {});
                      await onActivated();
                    },
                    label('루트를 활성화했습니다.', 'Root activated.'),
                  )
                }
              >
                {label('루트 활성화', 'Activate root')}
              </button>
            )}
            <button
              disabled={busy}
              aria-expanded={rotating === row.id}
              onClick={() => setRotating(rotating === row.id ? null : row.id)}
            >
              {label('인증 키 교체', 'Rotate credentials')}
            </button>
          </div>
          {rotating === row.id && (
            <form
              className="storage-form"
              onSubmit={(e) => {
                e.preventDefault();
                const values = Object.fromEntries(
                  new FormData(e.currentTarget),
                );
                void action(
                  async () => {
                    await post(
                      'admin/storage/' + row.id + '/credentials',
                      values,
                    );
                    setRotating(null);
                  },
                  label(
                    '검증한 새 키를 적용했습니다.',
                    'Verified credentials applied.',
                  ),
                );
              }}
            >
              {credentials()}
              <button disabled={busy}>
                {label('새 키 시험 및 적용', 'Test and apply credentials')}
              </button>
            </form>
          )}
        </article>
      ))}
      <h3>{label('저장소 추가', 'Add storage')}</h3>
      <form className="storage-form" onSubmit={register}>
        <label>
          {label('표시 이름', 'Display name')}
          <input name="displayName" required maxLength={100} />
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
              ].map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
        )}
        <label>
          {label('버킷 이름', 'Bucket name')}
          <input name="bucket" required />
        </label>
        {credentials()}
        <button className="primary" disabled={busy}>
          {label('저장소 등록', 'Register storage')}
        </button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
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
