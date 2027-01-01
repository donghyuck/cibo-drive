import {ContentSkeleton} from './content-skeleton';
import { ChevronDown, KeyRound, Pencil, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';
import { StorageProviderIcon, storageProvider } from './storage-provider';
import { StorageUsage } from './storage-usage';
import { CredentialsFields, StorageRegistration } from './storage-registration';

type Store = {
  atlas?:boolean;prefix?:string;principal?:string;source?:string;
  id: number;
  name: string;
  provider: string | null;
  region: string | null;
  bucket: string | null;
  state: string;
  testedAt: string | null;
  writesPaused: boolean;
  managedBytes?: string | null;
  configurationSource: 'database' | 'environment' | 'recovery';
  canImportEnvironment: boolean;
};
export type RootPermissions = {read:boolean;create:boolean;update:boolean;delete:boolean};
export type StorageRoot = {
  id: string;
  storageId: number;
  name: string;
  folderName: string;
  writesPaused?: boolean;
  provider: string | null;
  permissions?: RootPermissions;
};

export function StorageSettings({
  onRootsChanged,
  team = false,
}: {
  team?: boolean;
  onRootsChanged: () => Promise<void>;
}) {
  const { label, language } = useDriveLocale();
  const path = team ? 'team/storage' : 'admin/storage';
  const [stores, setStores] = useState<Store[]>([]);
  const [loading, setLoading] = useState(true);
  const [providerChoice, setProviderChoice] = useState('oci');
  const [adding, setAdding] = useState(false);
  const [managedId, setManagedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{
    id: number;
    field: 'name' | 'credentials' | 'import';
  } | null>(null);
  const date = new Intl.DateTimeFormat(language === 'ko' ? 'ko-KR' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const load = async () => setStores(await api(path));
  const test = (id: number) =>
    action(
      async () => {
        await post(path + '/' + id + '/test', {});
      },
      label('연결 시험을 통과했습니다.', 'Connection test passed.'),
    );
  useEffect(() => {
    const controller = new AbortController();
    api(path, { signal: controller.signal })
      .then(setStores)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [path]);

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
        await post(path, values);
        setAdding(false);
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
        await post(path + '/' + id + '/' + field, values);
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
        {team
          ? label('팀 저장소 연결', 'Team storage connections')
          : label('저장소 연결', 'Storage connections')}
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
      {loading && <ContentSkeleton layout="settings" label={label('저장소를 불러오는 중…', 'Loading storage…')}/>}
      {!loading && !stores.length && !error && (
        <p className="storage-empty">
          {label('등록된 저장소가 없습니다.', 'No storage connections yet.')}
        </p>
      )}
      {!adding && !loading && <div className="storage-catalog">
        {['oci', 'naver'].map(key => {
          const provider = storageProvider(key);
          return <article className="plugin-card" key={key}>
            <StorageProviderIcon provider={key} />
            <div><strong>{provider.name}</strong><p>{label(provider.ko, provider.en)}</p></div>
            <button type="button" disabled={busy} onClick={() => {
              setProviderChoice(key);
              setAdding(true);
              setEditing(null);
              setManagedId(null);
            }}>{label('연결', 'Connect')}</button>
          </article>;
        })}
      </div>}
      <div id="storage-add" hidden={!adding}>
        {adding && (
          <StorageRegistration
            storagePath={path}
            initialProvider={providerChoice}
            busy={busy}
            onRegister={register}
            onCancel={() => setAdding(false)}
          />
        )}
      </div>
      <div className="storage-list">
        {stores.map((row) => {
          if(row.atlas){
            const source=stores.find(s=>s.id===2&&s.provider==='naver'&&s.name===row.source);
            return <AtlasStorage key={row.id} path={path} row={{...row,bucket:row.bucket??source?.bucket??null}}/>;
          }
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
          const importing =
            editing?.id === row.id && editing.field === 'import';
          const provider = storageProvider(row.provider);
          return (
            <article
              className="storage-entry"
              key={row.id}
              aria-labelledby={'storage-name-' + row.id}
            >
              <div className="storage-row">
                <div className="storage-row-heading">
                  <StorageProviderIcon provider={row.provider} />
                  <div className="storage-row-identity">
                    <h3 id={'storage-name-' + row.id}>{row.name}</h3>
                    <small>{provider.name}</small>
                    <small style={{display:'block',overflowWrap:'anywhere'}}>{label('버킷 이름','Bucket name')} {row.bucket || '—'} · {label('경로','Path')} /</small>
                    <p className="storage-provider-description">{label(provider.ko, provider.en)}</p>
                    <StorageUsage
                      capacity={row.managedBytes == null ? undefined : { usedBytes: Number(row.managedBytes) }}
                      scope={label('Cibo 관리 파일 · 보관 버전 포함', 'Cibo-managed files and retained versions')}
                      english={language !== 'ko'}
                    />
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
                            await post(path + '/' + row.id + '/activate', {});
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
                    <dt>{label('연결 설정', 'Configuration source')}</dt>
                    <dd>
                      {row.configurationSource === 'database'
                        ? label('DB 관리', 'Database')
                        : row.configurationSource === 'recovery'
                          ? label('복원 환경', 'Recovery configuration')
                          : label('환경 설정', 'Server environment')}
                    </dd>
                  </div>
                  <div>
                    <dt>{label('버킷', 'Bucket')}</dt>
                    <dd>{row.bucket || '—'}</dd></div><div><dt>{label('경로','Path')}</dt><dd>/</dd>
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
                  {row.canImportEnvironment && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-expanded={importing}
                      aria-controls={'storage-import-' + row.id}
                      onClick={() =>
                        setEditing(
                          importing ? null : { id: row.id, field: 'import' },
                        )
                      }
                    >
                      {label('DB 관리로 전환', 'Switch to database management')}
                    </button>
                  )}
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
                            await post(path + '/' + row.id + '/write-state', {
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
                </div>
                <div
                  id={'storage-import-' + row.id}
                  className="storage-import"
                  hidden={!importing}
                >
                  <p>
                    {label(
                      '현재 OCI 버킷과 키를 그대로 사용합니다. 기존 파일과 원문 링크가 유지됩니다.',
                      'This uses the current OCI bucket and credentials. Existing files and source links stay available.',
                    )}
                  </p>
                  <div className="storage-form-actions">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(null)}
                    >
                      {label('취소', 'Cancel')}
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void action(
                          async () => {
                            await post(
                              path + '/' + row.id + '/import-environment',
                              {},
                            );
                            setEditing(null);
                          },
                          label(
                            '검증한 OCI 연결을 DB에 저장했습니다.',
                            'Verified OCI connection saved to the database.',
                          ),
                        )
                      }
                    >
                      {label('연결 시험 후 전환', 'Test and switch')}
                    </button>
                  </div>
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

type AtlasDocument = {id:string;name:string;text:string};
function AtlasStorage({path,row}:{path:string;row:Store}){
  const {label}=useDriveLocale();
  const [expanded,toggle]=useState(false);
  const [files,setFiles]=useState<AtlasDocument[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [ready,setReady]=useState(false);
  const endpoint=path+'/atlas';
  async function run(operation:()=>Promise<AtlasDocument[]>){
    setBusy(true);setError('');
    try{setFiles(await operation());setReady(true)}
    catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  async function upload(file:File){
    if(!/\.txt$/i.test(file.name)||file.size>16384)throw Error(label('16KB 이하의 TXT 파일을 선택하세요.','Choose a TXT file up to 16 KB.'));
    const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
    return post(endpoint+'/add',{name:file.name,text});
  }
  return <article className="storage-entry">
    <div className="storage-row">
      <div className="storage-row-heading"><StorageProviderIcon provider="naver"/>
        <div className="storage-row-identity"><h3>{row.name}</h3>
          <small>NAVER Cloud · {row.source}</small>
          <small style={{display:'block',overflowWrap:'anywhere'}}>{label('버킷 이름','Bucket name')} {row.bucket || '—'} · {label('경로','Path')} /{row.prefix}</small>
          <p className="storage-provider-description">{label('리뷰어 전용 · 읽기 권한','Reviewer only · Read access')} · {row.principal}</p>
        </div>
      </div>
      <div className="storage-actions">
        <button type="button" disabled={busy} aria-expanded={expanded} onClick={()=>{
          if(!expanded){setReady(false);void run(()=>api(endpoint))}else setFiles([]);
          toggle(!expanded);
        }}>{expanded?label('닫기','Close'):label('샘플 관리','Manage samples')}</button>
      </div>
    </div>
    {expanded&&<div className="atlas-library" aria-busy={busy}>
      <p>{label('등록한 파일은 로그아웃 후에도 유지되며 모든 Atlas 리뷰어에게 공개됩니다. 실제 업무 자료나 개인정보는 올리지 마세요.','Files persist after logout and are visible to all Atlas reviewers. Use fictional data only.')}</p>
      {error&&<p role="alert">{error}</p>}
      {busy&&<p role="status">{label('처리 중…','Working…')}</p>}
      {ready&&<>
        <label>{label('샘플 등록','Add sample')} · UTF-8 TXT · 16 KB · {files.length}/10
          <input type="file" accept=".txt" disabled={busy||row.writesPaused||files.length>=10} onChange={e=>{
            const file=e.target.files?.[0];e.target.value='';if(file)void run(()=>upload(file));
          }}/>
        </label>
        {!files.length&&<p>{label('관리자가 등록한 샘플이 없습니다.','No shared samples yet.')}</p>}
        {files.map(f=><div key={f.id} className="storage-row">
          <details><summary>{f.name}</summary><pre>{f.text}</pre></details>
          <button type="button" disabled={busy||row.writesPaused} onClick={()=>{
            if(window.confirm(f.name+label(' 파일을 모든 리뷰어의 공유 목록에서 삭제할까요?',' — Remove for all reviewers?')))void run(()=>post(endpoint+'/remove',{id:f.id}));
          }}>{label('삭제','Remove')}</button>
        </div>)}
      </>}
    </div>}
  </article>;
}
