import { useEffect, useState, useRef } from 'react';
import { api, post } from './drive-api';
const labels = {
  add: '추가',
  modify: '수정',
  move: '이동',
  rename: '이름 변경',
  delete: '삭제',
};
type Entry = {
  group: string;
  action: keyof typeof labels;
  path: string;
  from?: string;
  folder: boolean;
  reason?: string;
  exported: boolean;
};
type Preview = {
  review: string;
  author: string;
  revision: number;
  entries: Entry[];
};
type Status = {
  job?: {
    phase: string;
    done: number;
    total: number;
    revision?: number;
    error?: string;
    skipped: number;
  };
  history: {
    id: string;
    revision?: number;
    message: string;
    author: string;
    at: string;
    paths: string[];
    skipped: number;
  }[];
};
export function useGoogleCommit(
  endpoint: string,
  root: string,
  changed: () => void,
) {
  const url = endpoint ? endpoint + '/commit' : '';
  const query = '?' + new URLSearchParams({ root });
  const [state, set] = useState<{ url: string; data: Status }>();
  const [tick, reload] = useState(0);
  const [offline, fail] = useState(false);
  const refresh = useRef(changed);
  refresh.current = changed;
  const data = state?.url === url + query ? state.data : undefined;
  const job = data?.job;
  const active = !!job && !job.error && !job.revision;
  useEffect(() => {
    if (!url) return;
    let closed = false,
      timer: number;
    let watching = false;
    async function poll() {
      try {
        const result: Status = await api(url + query);
        if (closed) return;
        set({ url: url + query, data: result });
        fail(false);
        if (result.job && !result.job.error && !result.job.revision) {
          watching = true;
          timer = window.setTimeout(poll, 1200);
        } else if ((watching || tick) && result.job?.revision)
          refresh.current();
      } catch {
        if (!closed) {
          fail(true);
          timer = window.setTimeout(poll, 5000);
        }
      }
    }
    void poll();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [url, query, tick]);
  const submit = async (action: string, body: object) => {
    try {
      await post(url + '/' + action + query, body);
    } finally {
      reload((n) => n + 1);
    }
  };
  const text = offline
    ? '커밋 상태 재확인 중'
    : (job?.error ??
      (job?.revision
        ? 'SVN r' +
          job.revision +
          ' 완료' +
          (job.skipped ? ' · ' + job.skipped + '개 보류' : '')
        : job
          ? '커밋 · ' + job.phase + ' ' + job.done + '/' + job.total
          : ''));
  return {
    url,
    query,
    submit,
    active,
    text,
    history: data?.history ?? [],
    ready: !!data && !offline,
  };
}
export function CommitPanel({
  commit,
  autoPreview,
  fileIds,
  exclude,
}: {
  commit: ReturnType<typeof useGoogleCommit>;
  autoPreview: boolean;
  fileIds?: string[];
  exclude: (entry: Entry) => void;
}) {
  const [plan, set] = useState<Preview>();
  const [selected, select] = useState<string[]>([]);
  const [message, edit] = useState<string>();
  const [confirmDelete, confirm] = useState(false);
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const pending = commit.history[0] && !commit.history[0].revision;
  const opened = useRef(false);
  useEffect(() => {
    if (!autoPreview || opened.current || !commit.ready) return;
    opened.current = true;
    if (!pending && !commit.active) void run('preview');
  }, [autoPreview, commit.ready, pending, commit.active]);
  const available = plan?.entries.filter((e) => !e.reason) ?? [];
  const adds = [
    ...new Set(
      available
        .filter(
          (e) =>
            e.action === 'add' &&
            available.every((x) => x.group !== e.group || x.action === 'add'),
        )
        .map((e) => e.group),
    ),
  ];
  const chosen = plan?.entries.filter((e) => selected.includes(e.group)) ?? [];
  const deletion = chosen.some((c) => c.action === 'delete');
  const suggested = chosen.length
    ? 'Google Drive · ' +
      labels[(chosen.find((e) => !e.folder) ?? chosen[0]).action] +
      ' ' +
      (chosen.find((e) => !e.folder) ?? chosen[0]).path +
      (chosen.length > 1 ? ' 외 ' + (chosen.length - 1) + '개' : '')
    : '';
  function choose(groups: string[]) {
    select(groups);
    confirm(false);
  }
  async function run(action: string) {
    wait(true);
    fail('');
    try {
      if (action === 'preview') {
        const next: Preview = await post(
          commit.url + '/preview' + commit.query,
          fileIds ? { fileIds } : { includeOutgoing: autoPreview },
        );
        set(next);
        choose(
          fileIds
            ? [
                ...new Set(
                  next.entries.filter((e) => !e.reason).map((e) => e.group),
                ),
              ]
            : [],
        );
        edit(undefined);
      } else {
        await commit.submit(
          action,
          action === 'verify'
            ? {}
            : {
                review: plan!.review,
                groups: selected,
                message: message ?? suggested,
                confirmDelete,
              },
        );
        set(undefined);
      }
    } catch (e) {
      fail((e as Error).message);
      set(undefined);
    } finally {
      wait(false);
    }
  }
  return (
    <section className="drive-commit">
      {!commit.ready && !commit.text && <p role="status">커밋 상태 확인 중…</p>}
      {commit.text && <p role="status">{commit.text}</p>}
      {error && <p role="alert">{error}</p>}
      {!commit.active &&
        commit.ready &&
        (pending ? (
          <button disabled={busy} onClick={() => run('verify')}>
            전송 없이 결과 다시 확인
          </button>
        ) : !plan ? (
          <button disabled={busy} onClick={() => run('preview')}>
            {busy ? '두 저장소 확인 중…' : 'SVN 커밋 검토'}
          </button>
        ) : (
          <>
            <b>
              {plan.author} · SVN r{plan.revision} 기준
            </b>
            <small>
              {fileIds
                ? '선택한 파일과 필요한 상위 폴더만 커밋합니다.'
                : '폴더 변경은 하위 항목과 함께 선택됩니다. 선택한 항목만 커밋합니다.'}
            </small>
            {!plan.entries.length ? (
              <p>커밋할 변경이 없습니다.</p>
            ) : (
              <>
                <div className="commit-tools">
                  <strong>
                    선택 가능 {available.length}개 · 보류{' '}
                    {plan.entries.length - available.length}개
                  </strong>
                  {!fileIds && adds.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose(adds)}
                    >
                      신규 추가만 선택
                    </button>
                  )}
                  {chosen.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose([])}
                    >
                      선택 해제
                    </button>
                  )}
                </div>
                <div className="commit-list">
                  {plan.entries.map((e) => (
                    <div key={e.group + e.path}>
                      <label>
                        <input
                          type="checkbox"
                          disabled={busy || !!e.reason}
                          checked={selected.includes(e.group)}
                          onChange={(ev) =>
                            choose(
                              ev.target.checked
                                ? [...selected, e.group]
                                : selected.filter((g) => g !== e.group),
                            )
                          }
                        />
                        <span>
                          <b>{labels[e.action]}</b>{' '}
                          {e.from && e.from !== e.path ? e.from + ' → ' : ''}
                          {e.path}
                          {e.exported ? ' · Office 변환' : ''}
                          {e.reason && <small>보류 · {e.reason}</small>}
                        </span>
                      </label>
                      {!/[*\n]/.test(e.path + (e.from ?? '')) && (
                        <button disabled={busy} onClick={() => exclude(e)}>
                          동기화 제외
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <label className="commit-message">
                  커밋 메시지
                  <textarea
                    maxLength={1000}
                    disabled={busy}
                    value={message ?? suggested}
                    onChange={(e) => edit(e.target.value)}
                  />
                </label>
                {deletion && (
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmDelete}
                      onChange={(e) => confirm(e.target.checked)}
                    />{' '}
                    SVN에서 선택한 항목을 삭제합니다
                  </label>
                )}
                {!chosen.length && <small>커밋할 항목을 선택하세요.</small>}
                {chosen.length > 100 && (
                  <small>한 번에 100개까지 선택하세요.</small>
                )}
                <button
                  className="svn-primary"
                  disabled={
                    busy ||
                    !chosen.length ||
                    chosen.length > 100 ||
                    !(message ?? suggested).trim() ||
                    (deletion && !confirmDelete)
                  }
                  onClick={() => run('approve')}
                >
                  선택한 {chosen.length}개 SVN 커밋
                </button>
              </>
            )}
          </>
        ))}
      {commit.history.length > 0 && (
        <details>
          <summary>최근 커밋 이력</summary>
          {commit.history.map((h) => (
            <details key={h.id}>
              <summary>
                {h.revision ? 'r' + h.revision : '확인 필요'} · {h.author} ·{' '}
                {new Date(h.at).toLocaleString('ko-KR')} · {h.paths.length}개
              </summary>
              <p>{h.message}</p>
              {!!h.skipped && <small>보류 {h.skipped}개</small>}
              {h.paths.map((p) => (
                <small key={p}>{p}</small>
              ))}
            </details>
          ))}
        </details>
      )}
    </section>
  );
}
