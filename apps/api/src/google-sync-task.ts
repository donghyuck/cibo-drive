import { HttpError } from './drive-db.js';
import {
  selection,
  type Choice,
  type Outcome,
  type SyncEvent,
} from './google-selection.js';
import { z } from 'zod';

type Scope = {
  drive: string;
  account: string;
  root: string;
  binding: string;
  session: string;
};
type Task = {
  id: string;
  started: number;
  finished?: number;
  status: 'running' | 'done' | 'partial' | 'failed';
  choices: Choice[];
  results: Outcome[];
  phase: SyncEvent['phase'];
  index: number;
  error?: string;
};
type Run = (report: (event: SyncEvent) => void) => Promise<Outcome[]>;

// Keep only the most recent operation per binding. An HTTP disconnect is not
// cancellation. Credentials and file bytes never enter the status cache.
export function googleSyncTasks() {
  const tasks = new Map<string, { scope: Scope; task: Task }>();
  function get(scope: Scope) {
    const entry = tasks.get(scope.binding);
    if (
      !entry ||
      entry.scope.account !== scope.account ||
      entry.scope.drive !== scope.drive ||
      entry.scope.root !== scope.root ||
      entry.scope.session !== scope.session
    )
      return;
    return entry.task;
  }
  function start(scope: Scope, id: string, body: unknown, run: Run) {
    const input = selection.safeParse(body);
    if (!input.success || !z.uuid().safeParse(id).success)
      throw new HttpError(400, '선택한 작업을 확인하세요.');
    const previous = get(scope);
    if (previous?.id === id) return previous;
    if (tasks.get(scope.binding)?.task.status === 'running')
      throw new HttpError(409, '이미 동기화가 진행 중입니다.');
    if (
      [...tasks.values()].filter((x) => x.task.status === 'running').length >= 3
    )
      throw new HttpError(
        429,
        '다른 동기화가 진행 중입니다. 잠시 후 다시 시도하세요.',
      );
    const task: Task = {
      id,
      status: 'running',
      choices: input.data.choices,
      started: Date.now(),
      phase: 'checking',
      index: 0,
      results: [],
    };
    tasks.set(scope.binding, { scope, task });
    async function execute() {
      try {
        task.results = await run((event) => {
          task.phase = event.phase;
          task.index = event.index;
          if (event.outcome) task.results.push(event.outcome);
        });
      } catch (error) {
        task.error =
          error instanceof HttpError
            ? error.message
            : '처리 결과를 확인할 수 없습니다. 다시 비교하세요.';
      } finally {
        const successes = task.results.filter((r) => r.ok).length;
        task.status =
          successes === task.choices.length && !task.error
            ? 'done'
            : successes
              ? 'partial'
              : 'failed';
        task.finished = Date.now();
        setTimeout(() => {
          if (tasks.get(scope.binding)?.task === task)
            tasks.delete(scope.binding);
        }, 15 * 60_000).unref();
      }
    }
    void execute();
    return task;
  }
  return { start, get };
}
