import { useSyncExternalStore } from 'react';
import { currentTeam, post } from '../../shared/api/drive-api';
import { streamBatch, type SyncProgress } from './svn-progress';
import type { Change } from './svn-review-model';

type Request = {
  folderId: string;
  overwriteId?: string;
  range: string | null;
  rows: Change[];
  includeHidden: boolean;
  includeSubfolders: boolean;
  deleteConfirmed: boolean;
  label: (ko: string, en: string) => string;
};
type State =
  | { progress: SyncProgress; rows: Change[]; range: string | null }
  | { notice: string; failed: boolean };
const tasks = new Map<string, State>();
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
function publish(key: string, state?: State) {
  if (state) tasks.set(key, state);
  else tasks.delete(key);
  for (const notify of listeners) notify();
}
function beforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  e.returnValue = true;
}

// A page owns the approved batch chain. Neither a dialog nor a folder view owns it.
// Keep no tickets in persistent storage; the server rechecks permissions on each POST.
async function execute(key: string, request: Request) {
  const {
    folderId,
    range,
    rows,
    includeHidden,
    includeSubfolders,
    deleteConfirmed,
    label,
  } = request;
  const team = currentTeam();
  const selection = rows.map((c) => c.choice!);
  const full = range !== null;
  const pull = 'svn-folder-sync/' + folderId;
  const started = Date.now();
  let completed = 0,
    batch = 0;
  function report(step: SyncProgress['step']) {
    publish(key, {
      range,
      rows,
      progress: {
        started,
        completed,
        count: selection.length,
        batch: batch || 1,
        step,
      },
    });
  }
  let result: State;
  window.addEventListener('beforeunload', beforeUnload);
  try {
    report({ phase: 'checking' });
    const options = { includeHidden, includeSubfolders, overwriteId: request.overwriteId };
    const preview = await post(pull + '/preview', options);
    const choices = new Set(
      preview.changes
        .filter((c: Change) => !c.reason || (full && c.afterChildren))
        .map((c: Change) => c.choice),
    );
    if (selection.some((k) => !choices.has(k)))
      throw Error(
        label(
          '변경 목록이 달라졌습니다. 다시 검토하세요.',
          'Changes differ. Review again.',
        ),
      );
    let next: { token: string; after?: string } | null = {
      token: preview.token,
    };
    while (next && completed < selection.length) {
      if (currentTeam() !== team)
        throw Error(
          label('팀이 변경되어 중단했습니다.', 'Team changed. Sync stopped.'),
        );
      batch++;
      report({ phase: 'checking' });
      const response: Awaited<ReturnType<typeof streamBatch>> =
        await streamBatch(
          pull + '/apply',
          {
            ...next,
            ...options,
            selection,
            overwriteConfirmed: request.overwriteId ? true : undefined,
            full,
            deleteConfirmed,
          },
          report,
        );
      if (!response.applied) break;
      completed += response.applied;
      next = response.next;
    }
    if (completed !== selection.length)
      throw Error(
        label('남은 변경을 다시 확인하세요.', 'Check remaining changes.'),
      );
    result = {
      failed: false,
      notice: label(
        '동기화 완료 · ' + completed + '개 반영',
        'Sync complete · ' + completed + ' applied',
      ),
    };
  } catch (e) {
    result = {
      failed: true,
      notice:
        label('동기화 중단 · ', 'Sync stopped · ') +
        completed +
        ' / ' +
        selection.length +
        label('개 반영 확인. ', ' confirmed. ') +
        (e as Error).message,
    };
  }
  publish(key, result);
  if (!Array.from(tasks.values()).some((t) => 'progress' in t))
    window.removeEventListener('beforeunload', beforeUnload);
  // Retain the result briefly if the user is viewing a different folder.
  window.setTimeout(() => {
    if (tasks.get(key) === result) publish(key);
  }, 300000);
}

export function useSyncTask(accountId: string, folderId: string) {
  const key = JSON.stringify([accountId, currentTeam(), folderId]);
  const state = useSyncExternalStore(
    subscribe,
    () => tasks.get(key),
    () => undefined,
  );
  return {
    active: state && 'progress' in state ? state : undefined,
    result: state && 'notice' in state ? state : undefined,
    dismiss: () => {
      if (state && 'notice' in state && tasks.get(key) === state) publish(key);
    },
    start(request: Request) {
      const existing = tasks.get(key);
      if (existing && 'progress' in existing) return;
      if (
        request.folderId !== folderId ||
        !request.rows.length ||
        (request.rows.some((c) => c.action === 'delete') &&
          !request.deleteConfirmed)
      )
        return;
      void execute(key, request);
    },
  };
}
