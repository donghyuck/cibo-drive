import { UiMessage, useDriveLocale as useUiLocale, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { useEffect, useState, useRef } from 'react';
import { api, post } from '../../shared/api/drive-api';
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
  const {t:localizedUi,language}=useUiLocale();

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
      {!commit.ready && !commit.text && <p role="status"><LocalizedUiText id="ui.checking-commit-status"/></p>}
      {commit.text && <p role="status">{commit.text}</p>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {!commit.active &&
        commit.ready &&
        (pending ? (
          <button disabled={busy} onClick={() => run('verify')}><LocalizedUiText id="ui.recheck-result-without-sending"/></button>
        ) : !plan ? (
          <button disabled={busy} onClick={() => run('preview')}>
            {busy ? localizedUi("ui.checking-both-stores") : localizedUi("ui.review-svn-commit")}
          </button>
        ) : (
          <>
            <b>
              {plan.author} · SVN r{plan.revision} <LocalizedUiText id="ui.base"/></b>
            <small>
              {fileIds
                ? localizedUi("ui.commit-only-selected-files-and-necessary")
                : localizedUi("ui.folder-changes-are-selected-together-with")}
            </small>
            {!plan.entries.length ? (
              <p><LocalizedUiText id="ui.no-changes-to-commit"/></p>
            ) : (
              <>
                <div className="commit-tools">
                  <strong><LocalizedUiText id="ui.available-to-select"/> {available.length}<LocalizedUiText id="ui.items-deferred" englishLeadingSpace/>{' '}
                    {plan.entries.length - available.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></strong>
                  {!fileIds && adds.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose(adds)}
                    ><LocalizedUiText id="ui.select-new-additions-only"/></button>
                  )}
                  {chosen.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose([])}
                    ><LocalizedUiText id="ui.clear-selection"/></button>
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
                          {e.exported ? localizedUi("ui.office-conversion") : ''}
                          {e.reason && <small><LocalizedUiText id="ui.deferred"/> {e.reason}</small>}
                        </span>
                      </label>
                      {!/[*\n]/.test(e.path + (e.from ?? '')) && (
                        <button disabled={busy} onClick={() => exclude(e)}><LocalizedUiText id="ui.exclude-from-sync"/></button>
                      )}
                    </div>
                  ))}
                </div>
                <label className="commit-message"><LocalizedUiText id="ui.commit-message"/><textarea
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
                    />{' '}<LocalizedUiText id="ui.delete-selected-items-from-svn"/></label>
                )}
                {!chosen.length && <small><LocalizedUiText id="ui.select-items-to-commit"/></small>}
                {chosen.length > 100 && (
                  <small><LocalizedUiText id="ui.select-up-to-100-at-once"/></small>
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
                ><LocalizedUiText id="ui.selected"/> {chosen.length}<LocalizedUiText id="ui.svn-commit-items" englishLeadingSpace/></button>
              </>
            )}
          </>
        ))}
      {commit.history.length > 0 && (
        <details>
          <summary><LocalizedUiText id="ui.recent-commit-history"/></summary>
          {commit.history.map((h) => (
            <details key={h.id}>
              <summary>
                {h.revision ? 'r' + h.revision : localizedUi("ui.review-needed")} · {h.author} ·{' '}
                {new Date(h.at).toLocaleString(language)} · {h.paths.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></summary>
              <p>{h.message}</p>
              {!!h.skipped && <small><LocalizedUiText id="ui.deferred-2"/> {h.skipped}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></small>}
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
