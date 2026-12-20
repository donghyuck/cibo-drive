import { useState, useEffect, useRef } from 'react';
import { X, GitCommitHorizontal } from 'lucide-react';
import { api, post } from './drive-api';

type Proposal = {
  state: string;
  author: string;
  directory: string;
  folder: string;
  revision: number;
  message: string;
  expiresAt: string;
  entries: { path: string; action: 'add' | 'modify'; folder: boolean }[];
  job?: {
    phase: string;
    done: number;
    total: number;
    error?: string;
    revision?: number;
    skipped: number;
  };
};
export function GoogleApprovalLink() {
  const [id, setId] = useState('');
  useEffect(() => {
    const read = () => {
      const key = new URLSearchParams(location.search).get('svnReview');
      setId(key && /^[a-f0-9-]{36}$/i.test(key) ? key : '');
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);
  return id ? (
    <Approval
      key={id}
      id={id}
      close={() => {
        const u = new URL(location.href);
        u.searchParams.delete('svnReview');
        history.replaceState(history.state, '', u);
        setId('');
      }}
    />
  ) : null;
}
function Approval({ id, close }: { id: string; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [request, set] = useState<Proposal>();
  const [failure, fail] = useState('');
  const [busy, wait] = useState(false);
  const [tick, refresh] = useState(0);
  const path = 'personal-drives/google-commit-requests/' + id;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let stop = false,
      timer: number;
    const read = async () => {
      try {
        const data: Proposal = await api(path);
        if (stop) return;
        set(data);
        fail('');
        if (['running', 'starting'].includes(data.state))
          timer = window.setTimeout(read, 2200);
      } catch (e) {
        if (!stop) fail((e as Error).message);
      }
    };
    void read();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [path, tick]);
  async function decide(action: 'approve' | 'reject') {
    if (busy || request?.state !== 'awaiting_approval') return;
    wait(true);
    try {
      const result = await post(path, { action });
      set({ ...request, ...result });
      refresh((n) => n + 1);
    } catch (e) {
      fail((e as Error).message + ' 이력을 확인한 뒤 다시 조회하세요.');
    } finally {
      wait(false);
    }
  }
  const job = request?.job;
  return (
    <div className="workspace">
      <dialog
        className="svn-unified agent-svn-request"
        ref={ref}
        aria-labelledby="agent-svn-title"
        onCancel={close}
      >
        <header>
          <div>
            <h2 id="agent-svn-title">SVN 커밋 승인</h2>
            <p>에이전트가 요청한 작업</p>
          </div>
          <button className="svn-x" aria-label="닫기" onClick={close}>
            <X size={16} />
          </button>
        </header>
        {failure ? (
          <p role="alert">{failure}</p>
        ) : !request ? (
          <p role="status">요청 확인 중…</p>
        ) : (
          <>
            <strong>{request.folder}</strong>
            <p className="svn-hint">
              {request.directory} · {request.author} · r{request.revision} 기준
            </p>
            <section aria-label="커밋 대상">
              {request.entries.map((e) => (
                <div key={e.path}>
                  <b>{e.action === 'add' ? '추가' : '수정'}</b>
                  <span>
                    {e.path}
                    {e.folder ? '/' : ''}
                  </span>
                </div>
              ))}
            </section>
            <strong>커밋 메시지</strong>
            <p className="agent-svn-message">{request.message}</p>
            {request.state === 'awaiting_approval' ? (
              <p className="svn-hint">
                {new Date(request.expiresAt).toLocaleTimeString('ko-KR')}까지
                승인할 수 있습니다. 변경된 항목은 보류하고 나머지는 본인 SVN
                계정으로 전송합니다.
              </p>
            ) : (
              <p role="status">
                {request.state === 'rejected'
                  ? '승인 요청을 거절했습니다.'
                  : (job?.error ??
                    (job?.revision
                      ? 'SVN r' +
                        job.revision +
                        ' 완료 · 보류 ' +
                        job.skipped +
                        '개'
                      : (job?.phase ?? '처리 중') +
                        ' ' +
                        (job?.done ?? 0) +
                        ' / ' +
                        request.entries.length))}
              </p>
            )}
          </>
        )}
        <footer>
          {failure ? (
            <button onClick={() => refresh((n) => n + 1)}>
              상태 다시 조회
            </button>
          ) : request?.state === 'awaiting_approval' ? (
            <>
              <button disabled={busy} onClick={() => decide('reject')}>
                거절
              </button>
              <button
                disabled={busy}
                className="svn-primary"
                onClick={() => decide('approve')}
              >
                <GitCommitHorizontal size={16} /> {request.entries.length}개
                승인하고 커밋
              </button>
            </>
          ) : (
            <button onClick={close}>닫기</button>
          )}
        </footer>
      </dialog>
    </div>
  );
}
