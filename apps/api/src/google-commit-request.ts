import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './drive-db.js';
import type { googleCommits, GoogleCommitContext } from './google-commit.js';

export const prepareInput = {
  bindingId: z.uuid(),
  fileIds: z
    .array(z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/))
    .min(1)
    .max(20),
  message: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .regex(/^[^\x00-\x08\x0b-\x1f\x7f]+$/),
};
const input = z.object(prepareInput).strict();
type Scope = GoogleCommitContext['scope'];
type Engine = ReturnType<typeof googleCommits>;
type Request = {
  token: string;
  scope: Scope;
  message: string;
  expires: number;
  label: string;
  directory: string;
  preview: Awaited<ReturnType<Engine['preview']>>;
  state:
    | 'prepared'
    | 'awaiting_approval'
    | 'starting'
    | 'rejected'
    | 'submitted';
  job?: Awaited<ReturnType<Engine['start']>>['job'];
};
type Grant = {
  id: string;
  drive: string;
  root: string;
  account: string;
  label: string;
  directory: string;
};
const unavailable = () =>
  new HttpError(
    404,
    '승인 요청을 찾을 수 없거나 만료되었습니다. 커밋 이력을 확인하세요.',
  );
export function commitRequests(
  origin: string,
  engine: Engine,
  grant: (token: string, id: string) => Promise<Grant | undefined>,
  context: (
    scope: Scope,
    recheck: () => Promise<void>,
  ) => Promise<GoogleCommitContext>,
) {
  const requests = new Map<string, Request>();
  async function check(r: Request) {
    const s = r.scope;
    const g = await grant(r.token, s.binding);
    if (
      !g ||
      g.account !== s.account ||
      g.drive !== s.drive ||
      g.root !== s.root ||
      g.directory !== r.directory ||
      g.label !== r.label
    )
      throw unavailable();
  }
  async function find(account: string, id: string, token?: string) {
    const r = requests.get(id);
    if (
      !r ||
      r.scope.account !== account ||
      (token !== undefined && token !== r.token) ||
      Date.now() >= r.expires
    )
      throw unavailable();
    await check(r);
    return r;
  }
  function progress(r: Request) {
    const job = r.job;
    const state = job
      ? job.revision
        ? 'completed'
        : job.error
          ? 'held'
          : 'running'
      : r.state;
    return { state, expiresAt: new Date(r.expires).toISOString(), job };
  }
  async function prepare(
    token: string,
    account: string,
    args: z.infer<typeof input>,
  ) {
    const a = input.parse(args);
    if (new Set(a.fileIds).size !== a.fileIds.length)
      throw new HttpError(400, '중복 파일을 제거하세요.');
    const g = await grant(token, a.bindingId);
    if (!g || g.account !== account) throw unavailable();
    const requestId = randomUUID();
    const scope = {
      account,
      binding: g.id,
      drive: g.drive,
      root: g.root,
      session: 'proposal:' + requestId,
    };
    const preview = await engine.preview(await context(scope, async () => {}), {
      fileIds: a.fileIds,
    });
    if (
      !preview.entries.length ||
      preview.entries.length > 100 ||
      preview.entries.some(
        (e) => e.reason || !['add', 'modify'].includes(e.action),
      )
    )
      throw new HttpError(409, '충돌 또는 경로를 확인하고 다시 검토하세요.');
    const r: Request = {
      token,
      scope,
      label: g.label,
      directory: g.directory,
      message: a.message,
      expires: Date.now() + 590000,
      preview,
      state: 'prepared',
    };
    await check(r);
    for (const [id, item] of requests)
      if (item.expires <= Date.now()) requests.delete(id);
    if (requests.size >= 32)
      throw new HttpError(
        429,
        '대기 중인 요청이 많습니다. 잠시 후 다시 시도하세요.',
      );
    requests.set(requestId, r);
    setTimeout(() => requests.delete(requestId), 26 * 60 * 1000).unref();
    const { author: _author, ...proposal } = details(r);
    return { requestId, ...progress(r), ...proposal };
  }
  function details(r: Request) {
    const { author, revision, entries } = r.preview;
    return {
      author,
      revision,
      folder: r.label,
      directory: r.directory,
      message: r.message,
      entries: entries.map(({ path, action, folder }) => ({
        path,
        action,
        folder,
      })),
    };
  }
  // The agent only requests approval. No tool argument can act as user consent.
  async function requestApproval(token: string, account: string, id: string) {
    const r = await find(account, id, token);
    if (r.state === 'prepared') r.state = 'awaiting_approval';
    if (r.state !== 'awaiting_approval') return progress(r);
    return {
      ...progress(r),
      approvalUrl: new URL('/?svnReview=' + id, origin).href,
      requiresBrowserApproval: true,
    };
  }
  async function status(token: string, account: string, id: string) {
    return progress(await find(account, id, token));
  }
  async function inspect(account: string, id: string) {
    const r = await find(account, id);
    if (r.state === 'prepared') throw unavailable();
    return { ...details(r), ...progress(r) };
  }
  async function decide(
    account: string,
    id: string,
    session: string,
    action: 'approve' | 'reject',
  ) {
    const r = await find(account, id);
    if (r.state !== 'awaiting_approval')
      throw new HttpError(409, '이미 처리된 요청입니다.');
    if (action === 'reject') {
      r.state = 'rejected';
      return progress(r);
    }
    r.state = 'starting';
    try {
      const ctx = await context({ ...r.scope, session }, () => check(r));
      await check(r);
      const { job } = await engine.start(
        ctx,
        {
          review: r.preview.review,
          message: r.message,
          groups: [...new Set(r.preview.entries.map((e) => e.group))],
          confirmDelete: false,
        },
        false,
        r.scope.session,
      );
      r.job = job;
      r.state = 'submitted';
      r.expires = Date.now() + 900000;
      return progress(r);
    } catch (error) {
      r.state = 'awaiting_approval';
      throw error;
    }
  }
  return { prepare, requestApproval, status, inspect, decide };
}
