import {usePage} from '../workspace/list-controls';
import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import {formatStorageBytes} from '../workspace/storage-usage';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import { useEffect, useState } from 'react';
import { api, post } from '../../shared/api/drive-api';

type Policy = {
  enabled: boolean;
  frequency: string;
  weekday: number;
  time: string;
  retentionDays: number;
};
type BackupDisk = { totalBytes: number; usedBytes: number; availableBytes: number };
type ArchiveInventory = {
  disk?: BackupDisk | null;
  files: { name: string; size: number; at: string }[];
  lastDeletion: {
    name: string;
    outcome: 'deleted' | 'absent' | 'failed';
  } | null;
};
type Status = {
  outcome: 'running' | 'success' | 'failed';
  lastSuccess?: string;
  startedAt: string;
};
const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
function date(value?: string,language='ko') {
  return value
    ? new Date(value).toLocaleString(language, { timeZone: 'Asia/Seoul' })
    : '기록 없음';
}
function diskSize(bytes:number) {return formatStorageBytes(bytes,1);}

function BackupCapacity({ disk }: { disk?: BackupDisk | null }) {
  const measured = disk && disk.totalBytes > 0;
  const used = measured ? disk.usedBytes / disk.totalBytes * 100 : 0;
  const available = measured ? disk.availableBytes / disk.totalBytes * 100 : 0;
  const reserved = measured ? Math.max(0, disk.totalBytes - disk.usedBytes - disk.availableBytes) : 0;
  return <section className="operation-block backup-capacity">
    <header><h3><LocalizedUiText id="ui.backup-disk-capacity"/></h3>{measured && <strong>{used.toFixed(1)}<LocalizedUiText id="ui.used"/></strong>}</header>
    {measured ? <>
      <div className="backup-capacity-bar" aria-hidden="true">
        <span style={{ width: used + '%' }} />
        <span style={{ width: available + '%' }} />
      </div>
      <dl>
        <div><dt><LocalizedUiText id="ui.total"/></dt><dd>{diskSize(disk.totalBytes)}</dd></div>
        <div><dt><LocalizedUiText id="ui.used-2"/></dt><dd>{diskSize(disk.usedBytes)}</dd></div>
        <div><dt><LocalizedUiText id="ui.available"/></dt><dd>{diskSize(disk.availableBytes)}</dd></div>
        {reserved > 0 && <div><dt><LocalizedUiText id="ui.system-reserved"/></dt><dd>{diskSize(reserved)}</dd></div>}
      </dl>
      <p><LocalizedUiText id="ui.based-on-the-disk-storing-local"/></p>
    </> : <p><LocalizedUiText id="ui.backup-server-disk-information-is-not"/></p>}
  </section>;
}

export function BackupSettings() {
  const {t:localizedUi,text:localize,language}=useUiLocale();

  const [policy, setPolicy] = useState<Policy | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [archives, setArchives] = useState<ArchiveInventory | null>(null);
  const history=usePage([...(archives?.files??[])].sort((a,b)=>b.at.localeCompare(a.at)),'backup');
  const [selected, setSelected] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError,setLoadError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let loading=false;
    const load = async () => {
      if (loading) return;
      loading=true;
      try {
        const data = await api('admin/backup', { signal: controller.signal });
        if (controller.signal.aborted) return;
        // Recover from an initial failure without replacing an unsaved edit.
        setPolicy(current=>current??data.settings);
        setLoadError('');
        setStatus(data.status);
        setArchives(data.archives);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError((error as Error).message);
      } finally {
        loading=false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [attempt]);
  async function send(run: boolean) {
    setBusy(true);
    try {
      await post(run ? 'admin/backup/run' : 'admin/backup', run ? {} : policy!);
      setMessage(
        run ? '서버에 백업을 요청했습니다.' : '백업 일정을 저장했습니다.',
      );
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function deleteArchive() {
    if (!selected || confirmation !== selected) return;
    setBusy(true);
    try {
      await post('admin/backup/delete', { name: selected, confirmation });
      setSelected('');
      setMessage('서버에 백업 사본 삭제를 요청했습니다.');
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin backup-settings">
      <h2><LocalizedUiText id="ui.backup-and-recovery"/></h2>
      <p>
        <strong><LocalizedUiText id="ui.backup-scope"/></strong> <LocalizedUiText id="ui.backs-up-cibo-managed-object-storage"/></p>
      <p>
        <strong><LocalizedUiText id="ui.storage-location"/></strong> <LocalizedUiText id="ui.encrypted-copies-are-kept-on-the"/></p>
      {message && <p role="status"><UiMessage text={message}/></p>}
      {loadError&&<div className="backup-load-error">
        <p role="alert"><UiMessage text={loadError}/></p>
        <button type="button" onClick={()=>{setLoadError('');retry(n=>n+1);}}><LocalizedUiText id="ui.try-again"/></button>
      </div>}
      {!policy && !loadError && <ContentSkeleton layout="settings" count={3} label={localizedUi("ui.loading-backup-schedule")}/>}
      {policy && (
        <>
          <BackupCapacity disk={archives?.disk} />
          <h2><LocalizedUiText id="ui.server-backup-schedule"/></h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(false);
            }}
          >
            <SettingSwitch
              label={localizedUi("ui.enable-automatic-backups")}
              description={localizedUi("ui.run-server-backups-automatically-on-the")}
              checked={policy.enabled}
                onChange={(e) =>
                  setPolicy({ ...policy, enabled: e.target.checked })
                }
            />
            <label><LocalizedUiText id="ui.frequency"/>{' '}
              <Dropdown
                className="form-select"
                aria-label={localizedUi("ui.frequency")}
                value={policy.frequency}
                onChange={(e) =>
                  setPolicy({ ...policy, frequency: e.target.value })
                }
              >
                <option value="daily"><LocalizedUiText id="ui.daily"/></option>
                <option value="weekly"><LocalizedUiText id="ui.weekly"/></option>
              </Dropdown>
            </label>
            {policy.frequency === 'weekly' && (
              <label><LocalizedUiText id="ui.day-of-week"/>{' '}
                <Dropdown
                  className="form-select"
                  aria-label={localizedUi("ui.day-of-week")}
                  value={policy.weekday}
                  onChange={(e) =>
                    setPolicy({ ...policy, weekday: Number(e.target.value) })
                  }
                >
                  {weekdays.map((d, i) => (
                    <option key={d} value={i}>
                      {d}<LocalizedUiText id="ui.day-of-week"/></option>
                  ))}
                </Dropdown>
              </label>
            )}
            <label><LocalizedUiText id="ui.run-time-korea-time"/>{' '}
              <input
                required
                type="time"
                value={policy.time}
                onChange={(e) => setPolicy({ ...policy, time: e.target.value })}
              />
            </label>
            <label><LocalizedUiText id="ui.encrypted-backup-retention-days"/><input
                required
                type="number"
                min={1}
                max={365}
                step={1}
                value={
                  Number.isFinite(policy.retentionDays)
                    ? policy.retentionDays
                    : ''
                }
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    retentionDays: e.target.valueAsNumber,
                  })
                }
              />
            </label>
            <button className="primary" disabled={busy}><LocalizedUiText id="ui.save-schedule"/></button>
          </form>
          <section className="operation-block">
            <header>
              <h3><LocalizedUiText id="ui.run-status"/></h3>
              <button type="button" disabled={busy || status?.outcome === 'running'} onClick={() => void send(true)}><LocalizedUiText id="ui.back-up-now"/></button>
            </header>
            <ul className="operation-list backup-rows">
              <li><strong><LocalizedUiText id="ui.last-attempt"/></strong><span>{date(status?.startedAt,language)}</span>
                {status && <span className="backup-outcome" data-outcome={status.outcome}>
                  {{running:localizedUi("ui.in-progress"), success:localizedUi("ui.succeeded"), failed:localizedUi("ui.failed")}[status.outcome]}
                </span>}
              </li>
              <li><strong><LocalizedUiText id="ui.last-success"/></strong><span>{date(status?.lastSuccess,language)}</span></li>
            </ul>
            <small><LocalizedUiText id="ui.run-times-are-in-korea-standard"/></small>
          </section>
          <p><LocalizedUiText id="ui.retention-is-1-365-days-a"/></p>
          <section className="operation-block">
          <header><h3><LocalizedUiText id="ui.backup-history"/></h3></header>
          <p><LocalizedUiText id="ui.encrypted-copies-stored-on-the-server"/></p>
          {!archives ? (
            <p><LocalizedUiText id="ui.waiting-for-the-server-backup-list"/></p>
          ) : (
            <>
              {archives.lastDeletion && (
                <p role="status">
                  {archives.lastDeletion.name} ·
                  {
                    {
                      deleted: localizedUi("ui.deleted-2"),
                      absent: localizedUi("ui.already-deleted"),
                      failed: localizedUi("ui.delete-failed"),
                    }[archives.lastDeletion.outcome]
                  }
                </p>
              )}
              {archives.files.length === 0 && <p><LocalizedUiText id="ui.no-saved-backups"/></p>}
              <ul className="operation-list backup-rows backup-history">
                {history.items.map((file) => (
                  <li key={file.name}>
                    <div>
                      <strong>{file.name}</strong>
                      <small>
                        {date(file.at,language)} KST · {formatStorageBytes(file.size)}
                      </small>
                    </div>
                    {selected !== file.name ? (
                      <button
                        disabled={busy}
                        aria-label={file.name + localizedUi("ui.delete-2")}
                        onClick={() => {
                          setSelected(file.name);
                          setConfirmation('');
                        }}
                      ><LocalizedUiText id="ui.delete"/></button>
                    ) : (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void deleteArchive();
                        }}
                      >
                        <p><LocalizedUiText id="ui.permanently-deleting-this-server-copy-makes"/></p>
                        <label><LocalizedUiText id="ui.backup-filename-to-confirm"/><input
                            value={confirmation}
                            onChange={(e) => setConfirmation(e.target.value)}
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setSelected('')}
                        ><LocalizedUiText id="ui.cancel"/></button>
                        <button disabled={busy || confirmation !== selected}><LocalizedUiText id="ui.permanently-delete-copy"/></button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
              {history.controls}
            </>
          )}
          </section>
        </>
      )}
    </section>
  );
}
