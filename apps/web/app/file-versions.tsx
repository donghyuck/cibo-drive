import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

type Version = {
  revision: number;
  size: number | null;
  sha256: string | null;
  authorEmail: string | null;
  at: string | null;
  current: boolean;
};
type History = { currentRevision: number; versions: Version[] };

export function FileVersions({
  fileId,
  writable,
  onRestored,
}: {
  fileId: string;
  writable: boolean;
  onRestored: (revision: number) => void;
}) {
  const path = 'files/' + encodeURIComponent(fileId) + '/versions';
  const [history, setHistory] = useState<History | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    setHistory(null);
    api(path, { signal: c.signal })
      .then((data) => {
        if (!c.signal.aborted) setHistory(data);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [path, refresh]);
  async function restore() {
    if (!history || selected === null || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await post(path + '/restore', {
        sourceRevision: selected,
        expectedRevision: history.currentRevision,
      });
      onRestored(result.revision);
    } catch (e) {
      setSelected(null);
      setError((e as Error).message);
      setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="version-panel" aria-label="파일 버전 기록">
      <h3>버전 기록</h3>
      {error && <p role="alert">{error}</p>}
      {!history && !error && <p role="status">버전을 불러오는 중…</p>}
      {history && (
        <ul>
          {history.versions.map((v) => (
            <li key={v.revision}>
              <strong>
                v{v.revision}
                {v.current ? ' · 현재 버전' : ''}
              </strong>
              <p>
                {v.at
                  ? new Date(v.at).toLocaleString('ko-KR')
                  : '등록 시각 미기록'}{' '}
                · {v.authorEmail ?? '작성자 미기록'} ·{' '}
                {v.size === null
                  ? '크기 미기록'
                  : v.size.toLocaleString() + ' 바이트'}
              </p>
              {v.sha256 && (
                <details>
                  <summary>SHA-256 확인</summary>
                  <code>{v.sha256}</code>
                </details>
              )}
              {writable && !v.current && (
                <button disabled={busy} onClick={() => setSelected(v.revision)}>
                  v{v.revision} 복원
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {history && selected !== null && (
        <div>
          <p>
            v{selected}의 내용으로 새 버전 v{history.currentRevision + 1}을
            만드시겠습니까?
          </p>
          <button disabled={busy} onClick={() => setSelected(null)}>
            취소
          </button>{' '}
          <button
            disabled={busy}
            className="primary"
            onClick={() => void restore()}
          >
            복원 확인
          </button>
        </div>
      )}
    </section>
  );
}
