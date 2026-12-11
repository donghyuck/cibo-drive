import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { api } from './drive-api';
import { useDriveLocale } from './drive-language';

type BackupStatus = { startedAt: string; outcome: string };

function acknowledgedAt(key: string) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function BackupAlert({accountId, onOpen, visible = true}: {accountId:string; onOpen:() => void; visible?:boolean}) {
  const {label} = useDriveLocale();
  const storageKey = 'cibo.backup.acknowledged.' + accountId;
  const [acknowledged, setAcknowledged] = useState(0);
  const [failure, setFailure] = useState(0);
  useEffect(() => {
    setAcknowledged(acknowledgedAt(storageKey));
    function sync(event: StorageEvent) {
      if (event.key === storageKey || event.key === null)
        setAcknowledged(previous => Math.max(previous, acknowledgedAt(storageKey)));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey]);

  useEffect(() => {
    const controller = new AbortController();
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const {status}: {status:BackupStatus|null} = await api('admin/backup', {signal:controller.signal});
        if (controller.signal.aborted) return;
        const time = status ? Date.parse(status.startedAt) : 0;
        if (!Number.isFinite(time) || time < latest) return;
        latest = time;
        if (status?.outcome !== 'running') setFailure(status?.outcome === 'failed' ? time : 0);
      } catch {
        // Keep the last observed warning during a temporary network error.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 60_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [accountId]);

  function acknowledge() {
    const latest = Math.max(failure, acknowledgedAt(storageKey));
    setAcknowledged(latest);
    try { localStorage.setItem(storageKey, String(latest)); } catch {}
  }

  if (!visible || failure <= acknowledged) return null;
  return <section className="backup-warning-toast" aria-label={label('백업 알림','Backup notification')}>
    <TriangleAlert size={20} aria-hidden />
    <div role="alert">
      <strong>{label('서버 백업에 실패했습니다.','Server backup failed.')}</strong>
      <time dateTime={new Date(failure).toISOString()}>
        {new Date(failure).toLocaleString(label('ko-KR','en-US'), {timeZone:'Asia/Seoul'})} KST
      </time>
    </div>
    <div className="backup-warning-actions">
      <button type="button" onClick={() => { acknowledge(); onOpen(); }}>{label('백업 및 복구','Backup and recovery')}</button>
      <button type="button" onClick={acknowledge}>{label('확인','Acknowledge')}</button>
    </div>
  </section>;
}
