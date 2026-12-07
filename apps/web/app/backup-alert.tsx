import { useEffect, useState } from 'react';
import { api } from './drive-api';

type BackupStatus = { startedAt: string; outcome: string };

export function useBackupWarning(accountId: string | undefined, onFailure: () => void) {
  const [warning, setWarning] = useState<{ accountId: string; startedAt?: string }>();
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    const owner = accountId;
    let latest: { time: number; outcome?: string } | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { status }: { status: BackupStatus | null } = await api('admin/backup', {signal: controller.signal});
        if (controller.signal.aborted) return;
        const time = status ? Date.parse(status.startedAt) : 0;
        if (!Number.isFinite(time) || (latest && time < latest.time)) return;
        if (status?.outcome === 'failed' && latest && (time > latest.time || latest.outcome !== 'failed'))
          onFailure();
        latest = {time, outcome:status?.outcome};
        if (status?.outcome !== 'running')
          setWarning({accountId: owner, startedAt: status?.outcome === 'failed' ? status.startedAt : undefined});
      } catch {
        // Preserve the last known status while the request is unavailable.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 60_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [accountId, onFailure]);
  return warning?.accountId === accountId ? warning?.startedAt : undefined;
}
