import {Progress} from '../../shared/ui/ui-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, CheckCircle2, AlertTriangle, X } from 'lucide-react';
import { api } from '../../shared/api/drive-api';
import type { Choice, Outcome } from './google-svn';

const phases = {
  checking: '변경 목록 확인 중',
  processing: '항목 확인 중',
  reading: 'SVN 파일 읽는 중',
  backup: '원본 백업 중',
  saving: 'Google Drive 저장 중',
  staging: '커밋 후보 정리 중',
  finalizing: '결과 확인 중',
};
export type GoogleTask = {
  id: string;
  started: number;
  finished?: number;
  status: 'running' | 'done' | 'partial' | 'failed' | 'unknown';
  choices: Choice[];
  results: Outcome[];
  phase: keyof typeof phases;
  index: number;
  error?: string;
};

function visible(task?: GoogleTask) {
  if (!task || task.status === 'running') return task;
  try {
    if (sessionStorage.getItem('cibo.dismissed-sync.' + task.id))
      return undefined;
  } catch {}
  return task;
}
export function useGoogleTask(
  endpoint: string,
  root: string,
  initial: GoogleTask | undefined,
  dialogOpen: boolean,
  changed: () => void,
) {
  const [task, setTask] = useState(() => visible(initial));
  const [offline, setOffline] = useState(false);
  const [sending, setSending] = useState(false);
  const needsRefresh = useRef(initial?.status === 'running');
  const inFlight = useRef(false);
  const active = task?.status === 'running';
  const id = task?.id;
  const query = '?' + new URLSearchParams({ root });
  useEffect(() => {
    if (!active || !id || sending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>,
      failures = 0;
    const poll = async () => {
      try {
        const { task: latest } = await api(endpoint + '/task' + query, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
        });
        if (controller.signal.aborted) return;
        if (!latest || latest.id !== id)
          throw Error('동기화 기록을 찾지 못했습니다.');
        failures = 0;
        setOffline(false);
        setTask(latest);
        if (latest.status !== 'running') return;
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = (error as { status?: number }).status;
        setOffline(true);
        if ([401, 403, 404].includes(status ?? 0) || ++failures >= 5) {
          setTask(
            (t) =>
              t && {
                ...t,
                status: 'unknown',
                error:
                  '동기화 결과를 확인할 수 없습니다. 다시 실행하기 전에 폴더를 새로고침하세요.',
              },
          );
          return;
        }
      }
      timer = setTimeout(poll, failures ? 2000 : 850);
    };
    timer = setTimeout(poll, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint, query, active, id, sending]);
  useEffect(() => {
    if (
      !task ||
      task.status === 'unknown' ||
      active ||
      dialogOpen ||
      !needsRefresh.current
    )
      return;
    needsRefresh.current = false;
    changed();
  }, [task, active, dialogOpen, changed]);
  async function start(snapshot: string, choices: Choice[]) {
    if (active || inFlight.current || !choices.length) return;
    inFlight.current = true;
    const id = crypto.randomUUID();
    const started: GoogleTask = {
      id,
      status: 'running',
      phase: 'checking',
      choices,
      started: Date.now(),
      index: 0,
      results: [],
    };
    needsRefresh.current = true;
    setSending(true);
    setOffline(false);
    setTask(started);
    try {
      const response = await api(endpoint + '/apply' + query, {
        method: 'POST',
        signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json', 'X-Cibo-Sync-Task': id },
        body: JSON.stringify({ snapshot, choices }),
      });
      // Older servers return the final JSON response immediately.
      if (response.task) setTask(response.task);
      else if (Array.isArray(response.results)) {
        const ok = response.results.filter((r: Outcome) => r.ok).length;
        setTask({
          ...started,
          status: ok === choices.length ? 'done' : ok ? 'partial' : 'failed',
          results: response.results,
          finished: Date.now(),
        });
      }
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status && status < 500) {
        needsRefresh.current = false;
        setTask({
          ...started,
          status: 'failed',
          error: (error as Error).message,
          finished: Date.now(),
        });
      } else {
        // Lost acknowledgement: recover by polling, never repeat the write.
        setOffline(true);
      }
    } finally {
      setSending(false);
      inFlight.current = false;
    }
  }
  function dismiss() {
    if (task && !active) {
      try {
        sessionStorage.setItem('cibo.dismissed-sync.' + task.id, '1');
      } catch {}
      setTask(undefined);
    }
  }
  return { task, active, offline, start, dismiss };
}

export function GoogleProgress({
  task,
  offline,
}: {
  task: GoogleTask;
  offline: boolean;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - task.started) / 1000));
  const current = task.choices[task.index];
  const total = task.choices.length,
    completed = task.results.length;
  const failed = task.results.filter((r) => !r.ok).length;
  return (
    <div className="svn-mini-progress google-task-meter">
      <div className="svn-mini-head">
        <strong aria-live="polite">
          <LoaderCircle size={15} />
          {offline ? localizedUi("ui.reconnecting-to-progress") : phases[task.phase]}
        </strong>
        <span>
          {completed} / {total} · {Math.floor((100 * completed) / total)}%
        </span>
      </div>
      <Progress label={localizedUi("ui.sync-progress")} value={completed} max={total} />
      <div className="svn-mini-step">
        <span>{failed ? localizedUi("ui.review-needed-2") + failed + localizedUi("ui.items-2") : localizedUi("ui.syncing")}</span>
        <span title={current?.path}>
          {current?.action === 'restore'
            ? localizedUi("ui.create-restored-copy")
            : current?.path.split('/').at(-1)}
        </span>
        <time>
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </time>
      </div>
    </div>
  );
}

export function GoogleTaskNotice({
  task,
  open,
  dismiss,
}: {
  task: GoogleTask;
  open: () => void;
  dismiss: () => void;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const success = task.results.filter((r) => r.ok).length;
  const done = task.status === 'done';
  const title = done
    ? '동기화 완료'
    : task.status === 'partial'
      ? '동기화 일부 완료'
      : task.status === 'unknown'
        ? '동기화 결과 확인 필요'
        : '동기화 실패';
  return (
    <div className="google-task-notice" data-tone={done ? 'receive' : 'check'}>
      <strong role="status">
        {done ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
        {title} · {success} / {task.choices.length}<LocalizedUiText id="ui.items-succeeded" englishLeadingSpace/></strong>
      {task.finished && (
        <time>{new Date(task.finished).toLocaleTimeString(language)}</time>
      )}
      <button type="button" onClick={open}><LocalizedUiText id="ui.view-results"/></button>
      <button
        type="button"
        className="svn-refresh"
        aria-label={localizedUi("ui.close-sync-notification")}
        onClick={dismiss}
      >
        <X size={14} />
      </button>
    </div>
  );
}
