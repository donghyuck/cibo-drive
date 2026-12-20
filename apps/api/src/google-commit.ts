import { ignoreMatcher } from './google-ignore.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, transaction } from './drive-db.js';
import { personalSvnCredentials } from './personal-svn.js';
import { svnRemote, type Remote, type Baseline } from './svn-commit.js';
import { maxBatchBytes } from './svn-pull-source.js';
import { changed, sha, type googleSyncStore } from './google-sync-store.js';
import { compareGoogleSvn, type SvnHashes } from './google-svn-compare.js';
import { svnPullSource } from './svn-pull-source.js';
import { mappedFiles, type SyncState } from './google-selection.js';
import type { googleDrive } from './google-drive.js';
import { commitPlan, type Entry } from './google-commit-plan.js';

type Scope = {
  account: string;
  drive: string;
  root: string;
  binding: string;
  session: string;
};
export type GoogleCommitContext = {
  scope: Scope;
  browser: Pick<
    ReturnType<ReturnType<typeof googleDrive>['browser']>,
    'inventory'
  >;
  store: Pick<ReturnType<typeof googleSyncStore>, 'trashed'> & {readForCommit:(id:string,mime?:string)=>Promise<Buffer>};
  recheck: () => Promise<void>;
};
type RecordItem = {
  id: string;
  author: string;
  at: string;
  message: string;
  revision?: number;
  before: number;
  entries: Entry[];
  target: string;
  skipped: number;
};
type Link = {
  folder_id: string;
  directory: string;
  svn_id: string;
  sync_state: SyncState;
  baseline: Baseline[];
  commit_log: RecordItem[];
};
const digest = (...args: unknown[]) => sha(Buffer.from(JSON.stringify(args)));
const previewOptions = z
  .object({
    fileIds: z
      .array(z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/))
      .min(1)
      .max(100)
      .optional(),
    includeOutgoing: z.boolean().optional(),
  })
  .strict();
type Options = z.infer<typeof previewOptions>;
const approval = z
  .object({
    review: z.uuid(),
    groups: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .min(1)
      .max(100),
    message: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .regex(/^[^\0]+$/),
    confirmDelete: z.boolean(),
  })
  .strict();
const summary = (r: RecordItem) => ({
  id: r.id,
  at: r.at,
  author: r.author,
  message: r.message,
  revision: r.revision,
  skipped: r.skipped,
  paths: r.entries.map((e) => e.path),
});
type Job = {
  phase: string;
  done: number;
  total: number;
  error?: string;
  revision?: number;
  skipped: number;
};
export function googleCommits(
  settings: Pick<Settings, 'db' | 'serverEnv' | 'personalSvnSource'>,
  factory: typeof svnRemote = svnRemote,
) {
  const { db, serverEnv: env = process.env } = settings;
  const jobs = new Map<string, Job>();
  let occupied = false;
  const reviews = new Map<
    string,
    {
      key: string;
      until: number;
      identity: string;
      hashes?: SvnHashes;
      options: Options;
      entries: Entry[];
    }
  >();
  const key = (s: Scope) =>
    digest(s.account, s.drive, s.root, s.binding, s.session);
  async function load(s: Scope) {
    const {
      rows: [link],
    } = await db.query<Link>(
      "SELECT b.* FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id JOIN user_acnt a ON a.acnt_idntfr=d.account_id WHERE b.id=$1 AND b.drive_id=$2 AND b.root_id=$3 AND d.account_id=$4 AND a.acnt_stts_cd='active' AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id)))",
      [s.binding, s.drive, s.root, s.account],
    );
    if (!link) throw changed();
    return link;
  }
  async function repository(s: Scope, link: Link) {
    const { row, password } = await personalSvnCredentials(settings, link.svn_id, s.account);
    const remote = factory(
      { ...row, password, directory: link.directory },
      (env.CIBO_SVN_COMMIT_ORIGINS ?? '').split(',').filter(Boolean),
    );
    function policy(uuid: string) {
      const target = digest(s.binding, row.address, link.directory, uuid);
      const grant = digest(target, s.account, link.folder_id, link.svn_id, row.username);
      const saved = link.sync_state.commitGrant;
      const enabled = saved === undefined
        ? !!env.CIBO_GOOGLE_SVN_COMMIT_TARGET?.split(',').includes(target)
        : saved === grant;
      return { target, grant, enabled };
    }
    return { row, password, remote, policy };
  }

  async function permission(s: Scope, change?: { enabled: boolean; version: string }) {
    const link = await load(s);
    const { row, remote, policy } = await repository(s, link);
    const info = remote.info ? await remote.info() : await remote.snapshot([]);
    const { enabled, grant } = policy(info.uuid);
    const version = digest(grant, link.sync_state.generation, enabled);
    const describe = { enabled, version, author: row.username, address: row.address, directory: link.directory };
    if (!change) return describe;
    if (version !== change.version) throw changed();
    if (change.enabled === enabled) return describe;
    const generation = randomUUID();
    await transaction(db, async client => {
      const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987)) AS ok',[s.binding]);
      if (!lock.rows[0].ok) throw new HttpError(409,'동기화 또는 커밋이 끝난 후 변경하세요.');
      const updated = await client.query(
        `UPDATE google_svn_binding b SET sync_state=$1::jsonb, checked_at=NULL
         FROM personal_drive_connection d, personal_svn_connection c
         WHERE b.id=$2 AND b.drive_id=d.id AND d.id=$3 AND b.root_id=$4
           AND d.account_id=$5 AND c.account_id=$5 AND b.svn_id=c.id AND c.id=$6
           AND b.sync_state=$7::jsonb AND b.directory=$8 AND b.folder_id=$9
           AND c.address=$10 AND c.username=$11`,
        [{...link.sync_state, generation, commitGrant: change.enabled ? grant : false},
          s.binding,s.drive,s.root,s.account,link.svn_id,link.sync_state,link.directory,link.folder_id,row.address,row.username],
      );
      if (!updated.rowCount) throw changed();
    });
    return {...describe, enabled:change.enabled, version:digest(grant,generation,change.enabled)};
  }

  async function source(s: Scope, link: Link, paths?: string[], receiptOnly = false) {
    const message = '이 연결의 SVN 커밋이 활성화되지 않았습니다. 연결된 최상위 폴더의 SVN 연결 설정에서 커밋 권한을 확인하세요.';
    if (!receiptOnly && !link.sync_state.commitGrant &&
        (link.sync_state.commitGrant === false || !env.CIBO_GOOGLE_SVN_COMMIT_TARGET))
      throw new HttpError(403, message);
    const {row,password,remote,policy} = await repository(s,link);
    const snapshot = await remote.snapshot(paths);
    const {target,enabled} = policy(snapshot.uuid);
    if (!receiptOnly && !enabled) throw new HttpError(403, message);
    return {
      link,
      remote,
      snapshot,
      target,
      read: (item: import('./svn-pull-source.js').SourceItem) =>
        (settings.personalSvnSource ?? svnPullSource)(
          row.address,
          link.directory,
          row.username,
          password,
        ).read(item),
      sealed: row.sealed_password,
      author: row.username,
      identity: digest(
        target,
        row.id,
        row.username,
        row.sealed_password,
        link.folder_id,
        link.sync_state.generation,
      ),
    };
  }
  async function scan(
    ctx: GoogleCommitContext,
    options: Options,
    previous?: { entries: Entry[]; revision: number },
    cached?: {identity:string; hashes?:SvnHashes},
  ) {
    const link = await load(ctx.scope);
    if (link.commit_log[0] && !link.commit_log[0].revision)
      throw new HttpError(409, '이전 커밋 결과를 먼저 확인하세요.');
    const state = { ...link.sync_state };
    const ignore = ignoreMatcher(state.ignore ?? []);
    // An initial full comparison rules out ambiguous moves. For direct file
    // rechecks traverse only selected paths and ancestors at the same revision.
    const paths =
      options.fileIds && previous?.entries.length
        ? previous.entries.flatMap((e) => [e.path, e.physical ?? e.path])
        : undefined;
    const [src, files] = await Promise.all([
      source(ctx.scope, link, paths),
      ctx.browser.inventory(ctx.scope.root, link.folder_id, {
        ignore: (path, folder) =>
          ignore(path, folder) ||
          (!!paths &&
            !paths.some(
              (p) =>
                p === path.normalize('NFC') ||
                p.startsWith(path.normalize('NFC') + '/'),
            )),
      }),
    ]);
    const { snapshot } = src;
    if (paths && previous?.revision !== snapshot.revision)
      return scan(ctx, options, undefined, cached);

    let hashes: SvnHashes | undefined;
    let baseline = link.baseline;
    const requested = options.fileIds && new Set(options.fileIds);
    if (requested || options.includeOutgoing) {
      // Derive eligible candidates on the server, without changing saved staging.
      const mapped = mappedFiles(files, state).filter(
        (f) => !ignore(f.path, f.folder),
      );
      const byId = new Map(mapped.map((f) => [f.id, f]));
      const remote = snapshot.items.filter((f) => !ignore(f.path, f.folder));
      const comparison = await compareGoogleSvn(
        mapped,
        remote,
        baseline.filter((f) => !ignore(f.path, f.folder)),
        src.read,
        cached?.identity === src.identity ? cached.hashes : undefined,
      );
      // Only reuse strong path/size/ETag matches within the same approved review.
      hashes = comparison.hashes;
      const { rows } = comparison;
      const outgoing = rows.filter(
        (r) =>
          r.status === 'send' && !r.pairedPath && r.driveId && !r.duplicate,
      );
      const direct = outgoing.filter(
        (r) => !r.folder && requested?.has(r.driveId!),
      );
      const staged = requested ? [] : [...(state.staged ?? [])];
      for (const r of outgoing) {
        if (!r.driveId) continue;
        if (
          requested &&
          !direct.some(
            (f) =>
              r.driveId === f.driveId ||
              (r.folder && f.path.startsWith(r.path + '/')),
          )
        )
          continue;
        const g = byId.get(r.driveId);
        if (
          !g ||
          g.reason ||
          !g.version ||
          (!g.folder && !g.hash) ||
          staged.some((c) => c.id === g.id || c.target === r.path)
        )
          continue;
        const existing = remote.find((f) => f.path === r.path);
        if (
          existing &&
          !baseline.some(
            (b) =>
              b.id === g.id && b.path === r.path && b.etag === existing.etag,
          )
        )
          continue;
        staged.push({
          id: g.id,
          path: r.path,
          target: r.path,
          version: g.version,
          folder: g.folder,
          etag: existing?.etag,
        });
      }
      state.staged = staged;
      if (requested)
        baseline = baseline.filter((b) => staged.some((c) => c.id === b.id));
    }
    const entries = await commitPlan(
      files,
      snapshot.items,
      baseline,
      state,
      link.folder_id,
      ctx.store.trashed,
    );
    // Never return unrelated paths, even if an unselected sibling shares a new parent.
    if (requested) {
      const scoped = entries.filter(
        (e) =>
          !e.folder &&
          requested.has(e.driveId) &&
          ['add', 'modify'].includes(e.action),
      );
      const allowed = entries.filter(
        (e) =>
          scoped.includes(e) ||
          (e.folder &&
            e.action === 'add' &&
            scoped.some(
              (f) => f.group === e.group && f.path.startsWith(e.path + '/'),
            )),
      );
      await ctx.recheck();
      return { ...src, hashes, entries: allowed };
    }
    await ctx.recheck();
    return { ...src, hashes, entries };
  }
  async function prepare(ctx: GoogleCommitContext, body: unknown = {}) {
    const parsed = previewOptions.safeParse(body);
    if (!parsed.success) throw changed();
    const options = parsed.data;
    const { entries, identity, snapshot, author, hashes } = await scan(ctx, options);
    if (
      options.fileIds &&
      entries.filter((e) => !e.folder).length !== new Set(options.fileIds).size
    )
      throw new HttpError(
        409,
        '선택한 파일이 변경되었거나 충돌이 있습니다. 다시 비교하세요.',
      );
    const review = randomUUID();
    for (const [id, r] of reviews)
      if (r.until < Date.now() || (reviews.size >= 16 && !r.options.fileIds))
        reviews.delete(id);
    if (reviews.size >= 32)
      throw new HttpError(
        429,
        '대기 중인 커밋 검토가 많습니다. 잠시 후 다시 시도하세요.',
      );
    reviews.set(review, {
      key: key(ctx.scope),
      options,
      identity,
      hashes,
      entries,
      until: Date.now() + 600000,
    });
    return {
      review,
      author,
      revision: snapshot.revision,
      entries: entries.map(
        ({ path, from, action, group, folder, reason, mime }) => ({
          path,
          from,
          action,
          group,
          folder,
          reason,
          exported: !!mime,
        }),
      ),
    };
  }
  const inUse = () =>
    new HttpError(
      409,
      '다른 커밋을 검토하거나 처리 중입니다. 잠시 후 다시 시도하세요.',
    );
  async function preview(ctx: GoogleCommitContext, body: unknown = {}) {
    if (occupied) throw inUse();
    occupied = true;
    try {
      return await prepare(ctx, body);
    } finally {
      occupied = false;
    }
  }
  async function status(s: Scope) {
    const link = await load(s);
    return { job: jobs.get(key(s)), history: link.commit_log.map(summary) };
  }
  async function complete(s: Scope, remote: Remote, r: RecordItem) {
    const revision = await remote.receipt(r.id, r.before);
    if (!revision || revision <= r.before) throw changed();
    await remote.verify(r.entries, revision);
    const after = await remote.snapshot(
      r.entries.flatMap((e) => (e.from ? [e.from, e.path] : [e.path])),
    );
    const link = await load(s);
    const { row } = await personalSvnCredentials(
      settings,
      link.svn_id,
      s.account,
    );
    if (
      after.revision < revision ||
      digest(s.binding, row.address, link.directory, after.uuid) !== r.target
    )
      throw changed();
    if (link.commit_log[0]?.id !== r.id || link.commit_log[0].revision)
      throw changed();
    const state = link.sync_state;
    const ids = new Set(r.entries.map((e) => e.driveId));
    const baseline = link.baseline.filter(
      (b) =>
        !ids.has(b.id) &&
        !r.entries.some((e) => e.path === b.path || e.from === b.path),
    );
    state.exports = state.exports?.filter((x) => !ids.has(x.id)) ?? [];
    for (const e of r.entries) {
      const item = after.items.find((i) => i.path === e.path);
      if (after.revision === revision) {
        if (
          (e.action === 'delete'
            ? !!item
            : !item || item.folder !== e.folder) ||
          (e.from &&
            e.from !== e.path &&
            after.items.some((x) => x.path === e.from))
        )
          throw changed();
        if (item)
          baseline.push({
            id: e.driveId,
            path: e.path,
            hash: e.hash,
            folder: e.folder,
            etag: item.etag,
          });
      }
      if (e.mime && e.physical && e.version && e.hash)
        state.exports.push({
          id: e.driveId,
          version: e.version,
          physical: e.physical,
          path: e.path,
          hash: e.hash,
          size: e.size ?? 0,
        });
    }
    state.staged = state.staged?.filter((c) => !ids.has(c.id));
    state.generation = randomUUID();
    const result = await db.query(
      "UPDATE google_svn_binding SET baseline=$2,sync_state=$3,commit_log=$4,checked_at=NULL WHERE id=$1 AND commit_log->0->>'id'=$5 AND root_id=$6 AND drive_id=$7",
      [
        s.binding,
        JSON.stringify(baseline),
        state,
        JSON.stringify([{ ...r, revision }, ...link.commit_log.slice(1)]),
        r.id,
        s.root,
        s.drive,
      ],
    );
    if (!result.rowCount) throw changed();
    return revision;
  }
  async function start(
    ctx: GoogleCommitContext,
    body: unknown,
    verify = false,
    proposalSession?: string,
  ) {
    const s = ctx.scope;
    const input = approval.safeParse(body);
    const review = input.success ? reviews.get(input.data.review) : undefined;
    if (
      !verify &&
      (!input.success ||
        !review ||
        review.key !== key({ ...s, session: proposalSession ?? s.session }) ||
        review.until < Date.now())
    )
      throw changed();
    const selected =
      review?.entries.filter(
        (e) => input.success && input.data.groups.includes(e.group),
      ) ?? [];
    if (!verify && input.success) {
      if (
        !selected.length ||
        selected.length > 100 ||
        selected.some(
          (e) =>
            e.reason || (e.action === 'delete' && !input.data.confirmDelete),
        ) ||
        new Set(selected.map((e) => e.group)).size !== input.data.groups.length
      )
        throw changed();
    }
    if (occupied) throw inUse();
    occupied = true;
    const client = await db.connect().catch((e) => {
      occupied = false;
      throw e;
    });
    try {
      if (
        !(
          await client.query(
            'SELECT pg_try_advisory_lock(hashtextextended($1,5987)) AS ok',
            [s.binding],
          )
        ).rows[0].ok
      )
        throw new HttpError(409, '이 폴더에서 이미 작업이 진행 중입니다.');
    } catch (e) {
      occupied = false;
      client.release();
      throw e;
    }
    if (!verify && input.success) reviews.delete(input.data.review);
    const job: Job = {
      phase: '원본 확인',
      done: 0,
      total: selected.length,
      skipped: 0,
    };
    jobs.set(key(s), job);
    async function execute() {
      if (verify) {
        const { link, target, author, remote } = await source(s, await load(s), undefined, true);
        const r = link.commit_log[0];
        if (!r || r.revision || r.target !== target || r.author !== author)
          throw changed();
        job.phase = '결과 확인';
        job.revision = await complete(s, remote, r);
        return;
      }
      if (!input.success || !review) throw changed();
      const fresh = await scan(ctx, review.options, undefined, review);
      if (fresh.identity !== review.identity) throw changed();
      const groups = new Set(input.data.groups);
      const match = (list: Entry[], g: string) =>
        digest(list.filter((e) => e.group === g));
      function prune(entries: Entry[]) {
        for (const g of groups)
          if (match(entries, g) !== match(selected, g)) groups.delete(g);
      }
      prune(fresh.entries);
      const files = new Map<string, Buffer>();
      let size = 0;
      job.phase = '파일 준비';
      for (const e of selected) {
        if (groups.has(e.group) && e.put) {
          try {
            const bytes = await ctx.store.readForCommit(e.driveId, e.mime);
            if (!e.mime && sha(bytes) !== e.hash) throw changed();
            size += bytes.length;
            if (size <= maxBatchBytes) files.set(e.id, bytes);
          } catch {
            groups.delete(e.group);
          }
          if (size > maxBatchBytes)
            throw new HttpError(413, '한 번에 48 MiB까지 선택하세요.');
        }
        job.done++;
      }
      job.phase = '변경 재확인';
      const latest = await scan(ctx, review.options, {
        entries: fresh.entries,
        revision: fresh.snapshot.revision,
      }, fresh);
      if (latest.identity !== review.identity) throw changed();
      prune(latest.entries);
      const entries = selected
        .filter((e) => groups.has(e.group))
        .map((e) => {
          const bytes = files.get(e.id);
          return bytes ? { ...e, hash: sha(bytes), size: bytes.length } : e;
        });
      job.skipped = selected.length - entries.length;
      if (!entries.length)
        throw new HttpError(
          409,
          '모든 선택 항목이 변경되었거나 읽을 수 없어 보류했습니다.',
        );
      const { author, remote, snapshot, link, target } = latest;
      const record: RecordItem = {
        id: randomUUID(),
        before: snapshot.revision,
        author,
        target,
        entries,
        message: input.data.message,
        at: new Date().toISOString(),
        skipped: job.skipped,
      };
      if (proposalSession) await ctx.recheck();
      const access = await client.query(
        "SELECT 1 FROM lgn_ssn l JOIN user_acnt a USING(acnt_idntfr) JOIN personal_svn_connection s ON s.account_id=a.acnt_idntfr WHERE l.ssn_tkn_sha256=$1 AND l.acnt_idntfr=$2 AND l.expry_dt>now() AND a.acnt_stts_cd='active' AND s.id=$3 AND s.username=$4 AND s.sealed_password=$5",
        [s.session, s.account, link.svn_id, author, latest.sealed],
      );
      if (!access.rowCount) throw changed();
      const saved = await client.query(
        'UPDATE google_svn_binding SET commit_log=$2 WHERE id=$1 AND drive_id=$3 AND root_id=$4 AND sync_state=$5::jsonb AND commit_log=$6::jsonb',
        [
          s.binding,
          JSON.stringify([record, ...link.commit_log.slice(0, 19)]),
          s.drive,
          s.root,
          link.sync_state,
          JSON.stringify(link.commit_log),
        ],
      );
      if (!saved.rowCount) throw changed();
      job.phase = 'SVN 전송';
      // Persist the operation before submitting. Lost responses must never replay a write.
      try {
        await remote.submit(
          record.id,
          record.before,
          record.message,
          entries,
          files,
        );
      } catch {
        /* resolve by receipt only */
      }
      files.clear();
      job.phase = '결과 확인';
      job.revision = await complete(s, remote, record);
    }
    void execute()
      .then(() => {
        job.phase = '완료';
      })
      .catch((e) => {
        job.error =
          job.phase === '결과 확인'
            ? '커밋 결과 확인 필요 · 재전송 없이 다시 확인하세요.'
            : e instanceof HttpError
              ? e.message
              : '커밋을 중단했습니다. 다시 검토하세요.';
        job.phase = '보류';
      })
      .finally(async () => {
        occupied = false;
        try {
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,5987))',
            [s.binding],
          );
          client.release();
        } catch {
          client.release(true);
        }
        setTimeout(() => {
          if (jobs.get(key(s)) === job) jobs.delete(key(s));
        }, 900000).unref();
      });
    return { job };
  }
  return { preview, status, start, permission };
}
