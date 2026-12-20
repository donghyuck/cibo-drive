import { useState, useEffect, useRef } from 'react';
import { api, post } from './drive-api';
import { History, X } from 'lucide-react';

type Change = {
  id: string;
  action: string;
  before?: { name: string; revision: number };
  after: { name: string; revision: number };
  restored: string | null;
  svnRevision: number | null;
};
type Job = {
  id: string;
  title: string;
  client: string;
  at: string;
  author: string;
  canRestore: boolean;
  changes: Change[];
};
type Summary = {
  admin: boolean;
  keep: number;
  jobs: Job[];
  holds: { id: string; name: string }[];
};
type Review = {
  name: string;
  revision: number;
  count: number;
  items: {
    key: string;
    team: string;
    base: string;
    draft: string;
    simple: boolean;
  }[];
};
const actions: Record<string, string> = {
  create: '생성',
  update: '수정',
  rename: '이름 변경',
  move: '이동',
  trash: '휴지통 이동',
  restore: '복원',
};

export function ConflictReview({
  id,
  close,
}: {
  id: string;
  close: () => void;
}) {
  const [review, set] = useState<Review>();
  const [choices, select] = useState<Record<string, string>>({});
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const path = 'ai-jobs/conflict/' + id;
  useEffect(() => {
    dialog.current?.showModal();
    api(path)
      .then(set)
      .catch((e) => fail(e.message));
  }, [path]);
  async function approve() {
    setBusy(true);
    try {
      await post(path, {
        confirmed: true,
        choices,
        revision: review!.revision,
      });
      close();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog className="ai-dialog" ref={dialog} onCancel={close}>
      <header>
        <h2>충돌 검토</h2>
        <button aria-label="닫기" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {review && (
        <>
          <p>
            {review.name} · 현재 버전 {review.revision} · 충돌 {review.count}건
          </p>
          {review.items.map((item) => (
            <fieldset key={item.key}>
              <legend>{item.key}</legend>
              <p>
                기준값 <code>{item.base}</code>
              </p>
              {(['team', 'draft'] as const).map((option) => (
                <label key={option}>
                  <input
                    type="radio"
                    name={item.key}
                    checked={choices[item.key] === option}
                    disabled={option === 'draft' && !item.simple}
                    onChange={() => select({ ...choices, [item.key]: option })}
                  />
                  {option === 'team' ? '팀원 변경 유지' : 'AI 변경 적용'}
                  <code>{item[option]}</code>
                </label>
              ))}
            </fieldset>
          ))}
          <p>
            충돌하지 않은 변경도 함께 반영됩니다. 값은 최대 400자까지
            표시합니다.
          </p>
          <button
            className="primary"
            disabled={busy || review.count !== Object.keys(choices).length}
            onClick={approve}
          >
            선택한 변경 승인 및 저장
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </dialog>
  );
}

export function ReviewLink() {
  const [id, set] = useState('');
  useEffect(() => {
    const value = new URLSearchParams(location.search).get('aiReview');
    if (value && /^[a-f0-9-]{36}$/i.test(value)) set(value);
  }, []);
  return id ? (
    <ConflictReview
      id={id}
      close={() => {
        const u = new URL(location.href);
        u.searchParams.delete('aiReview');
        history.replaceState(null, '', u);
        set('');
      }}
    />
  ) : null;
}

export function AiHistory({
  id,
  updated,
}: {
  id: string;
  updated?: () => void;
}) {
  const [state, set] = useState<Summary>();
  const [review, setReview] = useState('');
  const [notice, message] = useState('');
  const [keep, setKeep] = useState(3);
  const [busy, pending] = useState(false);
  const [restore, confirm] = useState<{ job: Job; events: string[] }>();
  async function refresh() {
    const v = await api('ai-jobs/folder/' + id);
    set(v);
    setKeep(v.keep);
  }
  async function run(work: () => Promise<void>) {
    pending(true);
    message('');
    try {
      await work();
    } catch (e) {
      message((e as Error).message);
    } finally {
      pending(false);
    }
  }
  async function undo() {
    if (!restore) return;
    const data = await post('ai-jobs/' + restore.job.id + '/restore', {
      events: restore.events,
      confirmed: true,
    });
    const failed = data.results.filter(
      (r: { restored: boolean }) => !r.restored,
    );
    message(
      '복원 ' +
        (data.results.length - failed.length) +
        '건 · 보류 ' +
        failed.length +
        '건 ' +
        (failed[0]?.reason ?? ''),
    );
    confirm(undefined);
    await refresh();
    updated?.();
  }
  if (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true') return null;
  return (
    <section className="svn-folder-details ai-history">
      <details
        onToggle={(e) => {
          if (e.currentTarget.open) void run(refresh);
        }}
      >
        <summary>AI 작업 이력</summary>
        {state && (
          <>
            {state.admin && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await post('ai-jobs/retention', { keep });
                    await refresh();
                    message('팀 보관 정책을 저장했습니다.');
                  });
                }}
              >
                <label>
                  팀 파일별 이전 버전{' '}
                  <input
                    type="number"
                    min="1"
                    max="50"
                    value={keep}
                    onChange={(e) => setKeep(+e.target.value)}
                  />
                  개
                </label>
                <button disabled={busy || state.keep === keep}>저장</button>
              </form>
            )}
            {state.holds.map((h) => (
              <button key={h.id} onClick={() => setReview(h.id)}>
                충돌 검토 · {h.name}
              </button>
            ))}
            {!state.jobs.length && <p>기록된 작업이 없습니다.</p>}
            {state.jobs.map((job) => {
              const events = job.changes
                .filter((c) => !c.restored)
                .map((c) => c.id);
              return (
                <article key={job.id}>
                  <strong>
                    <History size={14} /> {job.title}
                  </strong>
                  <small>
                    {job.client} · {job.author}
                    <br />
                    {new Date(job.at).toLocaleString('ko-KR')}
                  </small>
                  {job.changes.map((c) => (
                    <div key={c.id}>
                      <span>
                        {c.after.name} · {actions[c.action]}{' '}
                        {c.before && c.action === 'update'
                          ? 'v' + c.before.revision + ' → v' + c.after.revision
                          : ''}
                        {c.svnRevision ? ' · r' + c.svnRevision : ''}
                      </span>
                      {c.restored ? (
                        <small>복원됨</small>
                      ) : (
                        job.canRestore && (
                          <button
                            onClick={() => confirm({ job, events: [c.id] })}
                          >
                            복원
                          </button>
                        )
                      )}
                    </div>
                  ))}
                  {events.length > 1 && job.canRestore && (
                    <button onClick={() => confirm({ job, events })}>
                      작업 전체 복원
                    </button>
                  )}
                  {restore?.job.id === job.id && (
                    <div className="ai-confirm">
                      <p>
                        {restore.events.length}건을 복원하고 작업을 종료합니다.
                        신규 항목은 휴지통으로 이동하며 이후 변경된 파일은
                        보류합니다.
                      </p>
                      <button
                        disabled={busy}
                        onClick={() => confirm(undefined)}
                      >
                        취소
                      </button>
                      <button disabled={busy} onClick={() => run(undo)}>
                        복원 확인
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </>
        )}
        {notice && <p role="status">{notice}</p>}
        {review && (
          <ConflictReview
            id={review}
            close={() => {
              setReview('');
              void run(refresh);
              updated?.();
            }}
          />
        )}
      </details>
    </section>
  );
}
