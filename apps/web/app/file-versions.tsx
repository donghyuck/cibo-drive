import { LoadingStatus } from './loading-status';
import { useEffect, useState } from 'react';
import { History as HistoryIcon, RotateCcw } from 'lucide-react';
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

function VersionChecksum({
  version,
  fileId,
}: {
  version: Version;
  fileId: string;
}) {
  const [result, setResult] = useState('');
  const [checking, setChecking] = useState(false);
  async function compare(load: () => Promise<ArrayBuffer>, label: string) {
    setChecking(true);
    setResult('');
    try {
      const bytes = await load();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      setResult(
        `${label} · ${bytes.byteLength.toLocaleString()}바이트 · ${hash === version.sha256 ? 'SHA-256 일치' : 'SHA-256 불일치'} · ${hash}`,
      );
    } catch (e) {
      setResult((e as Error).message);
    } finally {
      setChecking(false);
    }
  }
  return (
    <details className="version-integrity">
      <summary>무결성 확인</summary>
      <div>
        <small>기록된 SHA-256</small>
        <code>{version.sha256}</code>
        {version.current && (
          <button
            disabled={checking}
            onClick={() =>
              void compare(async () => {
                const response = await fetch(
                  '/api/files/' + encodeURIComponent(fileId),
                  { cache: 'no-store' },
                );
                if (!response.ok)
                  throw new Error(
                    '원본을 내려받을 수 없습니다. 접근 권한을 확인하세요.',
                  );
                return response.arrayBuffer();
              }, '웹 다운로드 원본')
            }
          >
            웹 원본 내려받아 비교
          </button>
        )}
        <label>
          내 파일과 비교{' '}
          <input
            type="file"
            disabled={checking}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size !== version.size && version.size !== null) {
                setResult(
                  `${file.name} · 크기 불일치 (${file.size.toLocaleString()}바이트)`,
                );
                return;
              }
              if (file.size > 64 * 1024 * 1024) {
                setResult('비교할 파일은 최대 64 MiB까지 지원합니다.');
                return;
              }
              void compare(() => file.arrayBuffer(), file.name);
            }}
          />
        </label>
        <p role="status">{checking ? '체크섬 계산 중…' : result}</p>
      </div>
    </details>
  );
}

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
      <div className="version-title">
        <HistoryIcon aria-hidden="true" size={21} />
        <h3>버전 기록</h3>
      </div>
      {error && <p role="alert">{error}</p>}
      {!history && !error && <LoadingStatus>버전을 불러오는 중…</LoadingStatus>}
      {!history && error && (
        <button
          onClick={() => {
            setError('');
            setRefresh((n) => n + 1);
          }}
        >
          다시 불러오기
        </button>
      )}
      {history && (
        <ol className="version-list">
          {history.versions.map((v, i) => (
            <li key={v.revision}>
              {i === 1 && (
                <h4>
                  보관된 버전 <span>{history.versions.length - 1}</span>
                </h4>
              )}
              <div
                className={
                  v.current ? 'version-card version-current' : 'version-card'
                }
              >
                <div className="version-card-top">
                  <strong>v{v.revision}</strong>
                  {v.current && (
                    <span className="version-label">현재 버전</span>
                  )}
                  {writable && !v.current && selected !== v.revision && (
                    <button
                      disabled={busy}
                      onClick={() => setSelected(v.revision)}
                      aria-label={`v${v.revision} 복원`}
                    >
                      <RotateCcw size={15} aria-hidden="true" />
                      복원
                    </button>
                  )}
                </div>
                <dl className="version-meta">
                  <div>
                    <dt>등록 일시</dt>
                    <dd>
                      {v.at ? (
                        <time dateTime={v.at}>
                          {new Date(v.at).toLocaleString('ko-KR')}
                        </time>
                      ) : (
                        '미기록'
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>작성자</dt>
                    <dd>{v.authorEmail ?? '미기록'}</dd>
                  </div>
                  <div>
                    <dt>크기</dt>
                    <dd>
                      {v.size === null
                        ? '미기록'
                        : v.size.toLocaleString() + ' 바이트'}
                    </dd>
                  </div>
                </dl>
                {v.sha256 && <VersionChecksum fileId={fileId} version={v} />}
                {selected === v.revision && writable && (
                  <div className="version-confirm">
                    <p>
                      <strong>v{v.revision}</strong>의 내용을 새 최신 버전{' '}
                      <strong>v{history.currentRevision + 1}</strong>으로
                      복원할까요?
                    </p>
                    <button disabled={busy} onClick={() => setSelected(null)}>
                      취소
                    </button>{' '}
                    <button
                      disabled={busy}
                      className="primary"
                      onClick={() => void restore()}
                    >
                      {busy ? '복원 중…' : '복원 확인'}
                    </button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {history?.versions.length === 1 && (
        <p>아직 보관된 이전 버전이 없습니다.</p>
      )}
    </section>
  );
}
