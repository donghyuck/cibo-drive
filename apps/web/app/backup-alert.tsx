import { useEffect, useState } from 'react';
import { api } from './drive-api';

export function BackupAlert({ onOpen }: { onOpen: () => void }) {
  const [failure, setFailure] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const { status } = await api('admin/backup', {
          signal: controller.signal,
        });
        if (!controller.signal.aborted)
          setFailure(status?.outcome === 'failed' ? status.startedAt : '');
      } catch {
        // Keep the last known status during a temporary network failure.
      }
    }
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, []);
  if (!failure) return null;
  return (
    <p role="alert">
      서버 백업 실패 ·{' '}
      {new Date(failure).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}{' '}
      KST <button onClick={onOpen}>백업 상태 확인</button>
    </p>
  );
}
