import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

const statuses = {
  extraction_failed: '본문 추출 실패',
  empty: '추출할 본문 없음',
  missing: '본문 처리 정보 없음',
  extracting: '본문 추출 대기 또는 처리 중',
  splitting: '검색 문단 생성 대기',
  failed: '임베딩 실패',
  disabled: '임베딩 모델 미설정',
  ready: '색인 완료',
  model_changed: '모델 변경으로 재색인 대기',
  pending: '임베딩 대기 또는 처리 중',
};
type Entry = {
  id: string;
  name: string;
  location: string[];
  status: keyof typeof statuses;
  reason: string | null;
  passages: number | null;
  indexed: number;
};
type Result = { enabled: boolean; entries: Entry[]; nextOffset: number | null };

export function IndexOperations() {
  const [result, setResult] = useState<Result | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function load(next: number, signal?: AbortSignal) {
    const page = await api('admin/indexing?offset=' + next, { signal });
    if (!signal?.aborted) {
      setResult(page);
      setOffset(next);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(0, controller.signal)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, []);
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin index-operations">
      <header>
        <h1>색인 관리</h1>
        <button disabled={busy} onClick={() => void act(() => load(offset))}>
          새로고침
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !result && <p role="status">색인 상태를 불러오는 중…</p>}
      {result && !result.enabled && (
        <p>서버에 임베딩 모델을 설정하면 임베딩 대기열을 처리합니다.</p>
      )}
      {result && result.entries.length === 0 && <p>표시할 문서가 없습니다.</p>}
      {result && result.entries.length > 0 && (
        <ul className="index-list">
          {result.entries.map((item) => (
            <li key={item.id}>
              <div>
                <strong>{item.name}</strong>
                {item.location.length > 1 && (
                  <small className="index-location">
                    {item.location.join(' / ')}
                  </small>
                )}
                <p>
                  {statuses[item.status]}
                  {item.passages !== null &&
                    ` · ${item.indexed}/${item.passages} 문단`}
                </p>
                {item.reason && <small>{item.reason}</small>}
              </div>
              {(item.status === 'extraction_failed' ||
                (result.enabled && item.status === 'failed')) && (
                <button
                  disabled={busy}
                  aria-label={item.name + ' 재시도'}
                  onClick={() =>
                    void act(async () => {
                      await post('admin/indexing/' + item.id + '/retry', {
                        stage:
                          item.status === 'failed' ? 'index' : 'extraction',
                      });
                      await load(0);
                      setNotice(item.name + ' 재시도를 대기열에 등록했습니다.');
                    })
                  }
                >
                  재시도
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {result && (offset > 0 || result.nextOffset !== null) && (
        <footer className="actions">
          <button
            disabled={busy || !offset}
            onClick={() => void act(() => load(Math.max(0, offset - 50)))}
          >
            이전
          </button>
          <button
            disabled={busy || result.nextOffset === null}
            onClick={() => {
              if (result.nextOffset !== null)
                void act(() => load(result.nextOffset!));
            }}
          >
            다음
          </button>
        </footer>
      )}
    </section>
  );
}
