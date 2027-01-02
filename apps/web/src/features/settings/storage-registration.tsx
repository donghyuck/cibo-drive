import {Dropdown} from '../../shared/ui/ui-controls';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../../shared/api/drive-api';
import { useDriveLocale } from '../../shared/i18n/drive-language';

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

type BucketLookup = { buckets: string[]; unavailable: boolean };

function isConnectionField(target: EventTarget | null) {
  return (
    (target instanceof HTMLInputElement ||
      target instanceof HTMLSelectElement) &&
    connectionFields.includes(target.name)
  );
}

export function StorageRegistration({
  storagePath,
  initialProvider = 'oci',
  busy,
  onRegister,
  onCancel,
}: {
  storagePath: 'admin/storage' | 'team/storage';
  initialProvider?: string;
  busy: boolean;
  onRegister: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { label } = useDriveLocale();
  const [provider, setProvider] = useState(initialProvider);
  const [bucket, setBucket] = useState('');
  const [preferManual, setPreferManual] = useState(false);
  const [lookup, setLookup] = useState<BucketLookup | null>(null);
  const [listing, setListing] = useState(false);
  const [needsDetails, setNeedsDetails] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const bucketPicker = useRef<HTMLSelectElement>(null);
  const lookupButton = useRef<HTMLButtonElement>(null);
  const buckets = lookup?.buckets ?? [];
  const canSelect = buckets.length > 0;
  const manual = preferManual || (lookup !== null && !canSelect);
  const selectedBucket = manual || buckets.includes(bucket) ? bucket : '';
  let listMessage = '';
  if (listing)
    listMessage = label(
      '연결 권한을 확인하고 버킷 목록을 불러오는 중입니다.',
      'Checking access and loading buckets…',
    );
  else if (lookup?.unavailable)
    listMessage = label(
      '버킷 목록을 조회할 수 없습니다. 버킷 이름을 직접 입력할 수 있습니다.',
      'Could not list buckets. You can enter a bucket name manually.',
    );
  else if (lookup && !canSelect)
    listMessage = label(
      '선택할 버킷이 없습니다. 버킷 이름을 직접 입력할 수 있습니다.',
      'No buckets were listed. You can enter a bucket name manually.',
    );
  else if (needsDetails)
    listMessage = label(
      '리전과 인증 키 등 연결 정보를 먼저 입력하세요.',
      'Enter the region and credentials first.',
    );
  else if (!lookup)
    listMessage = label(
      '연결 정보를 입력하고 버킷 입력 영역으로 이동하면 목록을 조회합니다.',
      'Move to the bucket controls after entering the connection details to list buckets.',
    );

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (
      canSelect &&
      !manual &&
      !listing &&
      document.activeElement === lookupButton.current
    )
      bucketPicker.current?.focus();
  }, [canSelect, manual, listing]);

  function clearLookup() {
    pending.current?.abort();
    pending.current = null;
    setListing(false);
    setNeedsDetails(false);
    setLookup(null);
    if (!manual) setBucket('');
  }

  async function list(form: HTMLFormElement, requested = false) {
    if (busy || pending.current || (!requested && lookup !== null)) return;
    const { provider, region, namespace, accessKeyId, secretAccessKey } =
      Object.fromEntries(new FormData(form));
    const required = [provider, region, accessKeyId, secretAccessKey];
    if (provider === 'oci') required.push(namespace);
    if (required.some((value) => !String(value ?? '').trim())) {
      if (requested) setNeedsDetails(true);
      return;
    }

    const controller = new AbortController();
    pending.current = controller;
    setListing(true);
    setNeedsDetails(false);
    try {
      const { buckets: found } = (await api(storagePath + '/buckets', {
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
      if (!controller.signal.aborted)
        setLookup({ buckets: found, unavailable: false });
    } catch {
      if (!controller.signal.aborted)
        setLookup({ buckets: [], unavailable: true });
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setListing(false);
      }
    }
  }

  return (
    <form
      className="storage-form storage-add-form"
      onSubmit={(event) => {
        if (busy || listing || !selectedBucket.trim()) event.preventDefault();
        else onRegister(event);
      }}
      onChange={(event) => {
        if (isConnectionField(event.target)) clearLookup();
      }}
      onBlur={(event) => {
        const nextFocus = event.relatedTarget;
        if (
          isConnectionField(event.target) &&
          nextFocus instanceof HTMLElement &&
          event.currentTarget.contains(nextFocus) &&
          nextFocus.closest('.storage-bucket-fields')
        ) {
          void list(event.currentTarget);
        }
      }}
    >
      <label>
        {label('표시 이름', 'Display name')}
        <input name="displayName" autoFocus required maxLength={100} />
      </label>
      <label>
        {label('사업자', 'Provider')}
        <Dropdown
          name="provider"
          value={provider}
          onChange={(event) => setProvider(event.target.value)}
        >
          <option value="oci">OCI</option>
          <option value="naver">NAVER Cloud</option>
        </Dropdown>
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
          <Dropdown name="region">
            {[
              'kr-standard',
              'us-standard',
              'sg-standard',
              'jp-standard',
              'de-standard',
            ].map((region) => (
              <option key={region}>{region}</option>
            ))}
          </Dropdown>
        </label>
      )}
      <CredentialsFields />
      <div className="storage-bucket-fields">
        {manual ? (
          <label>
            {label('버킷 이름', 'Bucket name')}
            <input
              name="bucket"
              value={bucket}
              onChange={(event) => {
                setPreferManual(true);
                setBucket(event.target.value);
              }}
              required
              maxLength={255}
            />
          </label>
        ) : (
          <label>
            {label('버킷 목록', 'Bucket list')}
            <Dropdown
              ref={bucketPicker}
              name="bucket"
              value={selectedBucket}
              disabled={!canSelect || listing || busy}
              onChange={(event) => setBucket(event.target.value)}
              required
            >
              <option value="" disabled>
                {label('버킷 선택', 'Choose a bucket')}
              </option>
              {buckets.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </Dropdown>
          </label>
        )}
        <div className="storage-bucket-search">
          <button
            ref={lookupButton}
            type="button"
            aria-disabled={busy || listing}
            onClick={(event) => {
              if (event.currentTarget.form)
                void list(event.currentTarget.form, true);
            }}
          >
            {label('버킷 목록 불러오기', 'List buckets')}
          </button>
          {(!manual || canSelect) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPreferManual(!manual);
                if (manual && !buckets.includes(bucket)) setBucket('');
              }}
            >
              {manual
                ? label('목록에서 선택', 'Choose from list')
                : label('직접 입력', 'Enter manually')}
            </button>
          )}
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
        <button
          className="primary"
          disabled={busy || listing || !selectedBucket.trim()}
        >
          {label('저장소 등록', 'Register storage')}
        </button>
      </div>
    </form>
  );
}
