import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './drive-api';
import { useDriveLocale } from './drive-language';

export function CredentialsFields() {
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

const connectionFields = [
  'provider',
  'region',
  'namespace',
  'accessKeyId',
  'secretAccessKey',
];

export function StorageRegistration({
  busy,
  onRegister,
  onCancel,
}: {
  busy: boolean;
  onRegister: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { label } = useDriveLocale();
  const [provider, setProvider] = useState('oci');
  const [bucket, setBucket] = useState('');
  const [buckets, setBuckets] = useState<string[]>([]);
  const [listing, setListing] = useState(false);
  const [listMessage, setListMessage] = useState('');
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  function clearBuckets() {
    pending.current?.abort();
    setListing(false);
    setListMessage('');
    setBuckets([]);
    if (buckets.includes(bucket)) setBucket('');
  }

  async function list(form: HTMLFormElement) {
    const { provider, region, namespace, accessKeyId, secretAccessKey } =
      Object.fromEntries(new FormData(form));
    const controller = new AbortController();
    pending.current = controller;
    setListing(true);
    setListMessage('');
    try {
      const { buckets } = (await api('admin/storage/buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          region,
          namespace,
          accessKeyId,
          secretAccessKey,
        }),
        signal: controller.signal,
      })) as { buckets: string[] };
      if (controller.signal.aborted) return;
      setBuckets(buckets);
      if (buckets.length === 0)
        setListMessage(
          label(
            '표시할 버킷이 없습니다. 버킷 이름을 직접 입력할 수 있습니다.',
            'No buckets were listed. You can enter a bucket name manually.',
          ),
        );
    } catch {
      if (controller.signal.aborted) return;
      setBuckets([]);
      setListMessage(
        label(
          '목록을 확인할 수 없습니다. 연결 정보를 확인하거나 버킷 이름을 직접 입력하세요.',
          'Could not list buckets. Check the connection details or enter a bucket name manually.',
        ),
      );
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setListing(false);
      }
    }
  }

  return (
    <form
      className="storage-form storage-add-form"
      onSubmit={onRegister}
      onChange={(event) => {
        if (
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLSelectElement
        ) {
          if (connectionFields.includes(event.target.name)) clearBuckets();
        }
      }}
    >
      <label>
        {label('표시 이름', 'Display name')}
        <input name="displayName" autoFocus required maxLength={100} />
      </label>
      <label>
        {label('사업자', 'Provider')}
        <select
          name="provider"
          value={provider}
          onChange={(event) => setProvider(event.target.value)}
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
      <CredentialsFields />
      <div className="storage-bucket-fields">
        <label>
          {label('버킷 이름', 'Bucket name')}
          <input
            name="bucket"
            value={bucket}
            onChange={(event) => setBucket(event.target.value)}
            required
            maxLength={255}
          />
        </label>
        <div className="storage-bucket-search">
          {buckets.length > 0 && (
            <label>
              {label('버킷 목록', 'Bucket list')}
              <select
                value={buckets.includes(bucket) ? bucket : ''}
                onChange={(event) => setBucket(event.target.value)}
              >
                <option value="" disabled>
                  {label('목록에서 선택', 'Choose a bucket')}
                </option>
                {buckets.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            disabled={busy || listing}
            onClick={(event) => {
              if (event.currentTarget.form) void list(event.currentTarget.form);
            }}
          >
            {listing
              ? label('불러오는 중…', 'Loading…')
              : label('버킷 목록 불러오기', 'List buckets')}
          </button>
        </div>
        {listMessage && (
          <p role="status" className="storage-bucket-feedback">
            {listMessage}
          </p>
        )}
      </div>
      <div className="storage-form-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          {label('취소', 'Cancel')}
        </button>
        <button className="primary" disabled={busy || listing}>
          {label('저장소 등록', 'Register storage')}
        </button>
      </div>
    </form>
  );
}
