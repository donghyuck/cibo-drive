import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

export function UploadSettings({onSaved}: {onSaved?: (limitMiB:number) => void}) {
  const [limit, setLimit] = useState('');
  const [max, setMax] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api('upload-policy', { signal: controller.signal })
      .then((p) => {
        if (!controller.signal.aborted) {
          setLimit(String(p.limitMiB));
          setMax(p.maxMiB);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setMessage(e.message);
      });
    return () => controller.abort();
  }, []);
  return (
    <section aria-label="업로드 설정">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const p = await post('admin/upload-policy', {
              limitMiB: Number(limit),
            });
            setLimit(String(p.limitMiB));
            onSaved?.(p.limitMiB);
            setMessage(
              `파일당 업로드 한도를 ${p.limitMiB} MiB로 저장했습니다.`,
            );
          } catch (e) {
            setMessage((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          파일당 업로드 한도 (MiB){' '}
          <input
            type="number"
            min={1}
            max={max}
            step={1}
            required
            value={limit}
            disabled={!max || busy}
            onChange={(e) => {
              setLimit(e.target.value);
              setMessage('');
            }}
          />
        </label>
        <button disabled={!max || busy}>한도 저장</button>
      </form>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
