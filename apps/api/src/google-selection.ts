import { ignoreMatcher } from './google-ignore.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DriveItem, Row } from './google-svn-compare.js';
import {
  maxBatchBytes,
  maxFileBytes,
  type SourceItem,
} from './svn-pull-source.js';
import {
  changed,
  deny,
  folderMime,
  sha,
  type Stored,
  type SyncStore,
} from './google-sync-store.js';
import { HttpError, nameOf } from './drive-db.js';

export const action = z.enum([
  'receive',
  'replace',
  'copy',
  'stage',
  'drivePath',
  'svnPath',
  'unstage',
  'restore',
]);
type Action = z.infer<typeof action>;
export const selection = z
  .object({
    snapshot: z.string().regex(/^[a-f0-9]{64}$/),
    choices: z
      .array(z.object({ path: z.string().min(1).max(2048), action }).strict())
      .min(1)
      .max(100),
  })
  .strict();
export type Choice = z.infer<typeof selection>['choices'][number];
export type Outcome = Choice & { ok: boolean; name?: string; message?: string };
export type SyncEvent = {
  phase:
    | 'checking'
    | 'processing'
    | 'reading'
    | 'backup'
    | 'saving'
    | 'staging'
    | 'finalizing';
  index: number;
  outcome?: Outcome;
};
type Backup = {
  id: string;
  path: string;
  version: string;
  hash?: string;
  at: string;
};
type Candidate = {
  path: string;
  id: string;
  version?: string;
  from?: string;
  target: string;
  etag?: string;
  folder: boolean;
};
export type SyncState = {
  // Missing inherits the legacy target list. Explicit denial overrides it.
  commitGrant?: string | false;
  generation?: string;
  exports?: {
    id: string;
    version: string;
    physical: string;
    path: string;
    hash: string;
    size: number;
  }[];
  ignore?: string[];
  backups?: Backup[];
  vault?: string;
  staged?: Candidate[];
  aliases?: { path: string; id: string; physical: string; kept: string[] }[];
};
export type Inventory = {
  files: DriveItem[];
  remote: SourceItem[];
  rows: Row[];
  state: SyncState;
  binding: string;
};
const norm = (s: string) => s.normalize('NFC');
const base = (path: string) => path.split('/').at(-1)!;
const parent = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
export const office: Record<string, [string, string]> = {
  'application/vnd.google-apps.document': [
    '.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  'application/vnd.google-apps.spreadsheet': [
    '.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
  'application/vnd.google-apps.presentation': [
    '.pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
};
export function mappedFiles(files: DriveItem[], state: SyncState) {
  if (state.exports?.length)
    files = files.map((f) => {
      const match = state.exports!.find(
        (x) => x.id === f.id && x.physical === norm(f.path),
      );
      if (
        !match ||
        !office[f.mimeType ?? ''] ||
        f.reason !== 'Google 문서 변환 미지원'
      )
        return f;
      return match.version === f.version
        ? {
            ...f,
            path: match.path,
            hash: match.hash,
            size: match.size,
            reason: undefined,
          }
        : { ...f, path: match.path };
    });
  const alias = state.aliases ?? [];
  if (!alias.length) return files;
  const byId = new Map(alias.map((a) => [a.id, a]));
  const kept = new Set(alias.flatMap((a) => a.kept));
  return files
    .filter((f) => !kept.has(f.id))
    .map((f) => {
      const a = byId.get(f.id);
      if (!a) return f;
      if (norm(f.path) !== a.physical)
        return { ...f, reason: '새 파일 연결 경로 확인 필요' };
      return { ...f, path: a.path };
    });
}

export function plan(data: Inventory) {
  const { files, remote, rows, state, binding } = data;
  const snapshot = sha(
    Buffer.from(JSON.stringify([binding, state.generation, files, remote])),
  );
  const byId = new Map(files.map((f) => [f.id, f]));
  const byPath = new Map(remote.map((r) => [norm(r.path), r]));
  const options = rows.map((row) => {
    const actions: Action[] = [];
    const g = row.driveId ? byId.get(row.driveId) : undefined;
    const r = byPath.get(row.pairedPath ?? row.path);
    const native = g?.mimeType ? office[g.mimeType] : undefined;
    const allowed =
      g && (!g.reason || (native && g.reason === 'Google 문서 변환 미지원'));
    const paired = row.pairedPath;
    if (paired && g && !g.reason) {
      if (r && r.size <= maxFileBytes) actions.push('svnPath');
      actions.push('drivePath');
    } else if (!row.duplicate && !paired) {
      if (
        row.status === 'receive' &&
        !g &&
        r &&
        (r.folder || r.size <= maxFileBytes)
      )
        actions.push('receive');
      if (
        g &&
        allowed &&
        !g.folder &&
        r &&
        !r.folder &&
        r.size <= maxFileBytes &&
        [
          'SVN 수정',
          '내용 다름',
          '양쪽 수정',
          'Google Drive 수정',
          'Google 문서 변환 미지원',
        ].includes(row.reason)
      ) {
        if (!native || row.path.toLowerCase().endsWith(native[0]))
          actions.push('replace');
        actions.push('copy');
      }
      if (
        g &&
        allowed &&
        (row.status === 'send' ||
          [
            '내용 다름',
            '양쪽 수정',
            'SVN 수정',
            'Google 문서 변환 미지원',
          ].includes(row.reason))
      )
        actions.push('stage');
    }
    const alias = state.aliases?.find((a) => a.id === g?.id);
    return { ...row, actions, physical: alias?.physical };
  });
  const ignored = ignoreMatcher(state.ignore ?? []);
  return {
    snapshot,
    rows: options,
    backups: (state.backups ?? [])
      .filter((b) => !ignored(b.path, false))
      .map(({ id, path, at }) => ({ id, path, at })),
    staged: (state.staged ?? []).map((c) => ({
      path: c.path,
      target: c.target,
      from: c.from,
      stale:
        byId.get(c.id)?.version !== c.version ||
        !byId.has(c.id) ||
        byPath.get(c.from ?? c.target)?.etag !== c.etag,
    })),
  };
}

type Context = {
  report?: (event: SyncEvent) => void;
  data: Inventory;
  store: SyncStore;
  folder: string;
  writable: boolean;
  read: (item: SourceItem) => Promise<Buffer>;
  check: (folder: string, expected: string) => Promise<void>;
  persist: (state: SyncState, reset?: string[]) => Promise<void>;
};
function safe(name: string) {
  if (nameOf(name) !== name || name.startsWith('.') || name.includes('%'))
    throw changed();
  return name;
}
function alternate(name: string, kind: string) {
  const n = name.lastIndexOf('.');
  const ext = n > 0 ? name.slice(n) : '';
  return safe(
    (n > 0 ? name.slice(0, n) : name).slice(0, 154) +
      ' (' +
      kind +
      ' ' +
      randomUUID().slice(0, 8) +
      ')' +
      ext,
  );
}
export async function applySelection(ctx: Context, body: unknown) {
  const parsed = selection.safeParse(body);
  if (!parsed.success) throw new HttpError(400, '선택한 작업을 확인하세요.');
  const { data, store, folder, check, persist } = ctx;
  const state = structuredClone(data.state);
  const results: Outcome[] = [];
  const phase = (phase: SyncEvent['phase']) =>
    ctx.report?.({ phase, index: results.length });
  const ignored = ignoreMatcher(state.ignore ?? []);
  const requireIncluded = (path: string, isFolder = false) => {
    if (ignored(path, isFolder))
      throw new HttpError(409, '동기화 제외 경로입니다.');
  };
  const planNow = plan(data);
  if (parsed.data.snapshot !== planNow.snapshot) throw changed();
  const choices = parsed.data.choices;
  const paths = new Set<string>();
  let total = 0;
  for (const c of choices) {
    if (paths.has(c.path)) throw changed();
    paths.add(c.path);
    if (c.action !== 'restore' && c.action !== 'unstage')
      requireIncluded(
        c.path,
        !!data.rows.find((r) => r.path === c.path)?.folder,
      );
    if (c.action === 'restore') {
      if (!state.backups?.some((b) => b.id === c.path)) throw changed();
    } else if (c.action === 'unstage') {
      if (!state.staged?.some((s) => s.path === c.path)) throw changed();
    } else {
      const row = planNow.rows.find((r) => r.path === c.path);
      if (!row?.actions.includes(c.action)) throw changed();
      if (['receive', 'copy', 'replace', 'svnPath'].includes(c.action))
        total += row.pairedPath
          ? (data.remote.find((f) => norm(f.path) === row.pairedPath)?.size ??
            0)
          : (row.svnSize ?? 0);
    }
    if (!['stage', 'drivePath', 'unstage'].includes(c.action) && !ctx.writable)
      throw deny();
  }
  if (total > maxBatchBytes)
    throw new HttpError(413, '한 번에 48 MiB까지 선택하세요.');
  const dirs = new Map<string, string>([['', folder]]);
  for (const entry of data.files)
    if (entry.folder && !entry.reason)
      dirs.set(norm(entry.path) + '/', entry.id);
  async function directory(prefix: string) {
    let id = folder,
      key = '';
    for (const name of prefix.split('/').filter(Boolean)) {
      safe(name);
      key += name + '/';
      const known = dirs.get(key);
      if (known) {
        id = known;
        continue;
      }
      if (!data.remote.some((r) => r.folder && norm(r.path) + '/' === key))
        throw changed();
      await check(id, parent(key.slice(0, -1)));
      if (await store.find(id, name)) throw changed();
      const made = await store.create(id, name);
      if (
        made.parents?.[0] !== id ||
        made.name !== name ||
        made.mimeType !== folderMime
      )
        throw changed();
      id = made.id;
      dirs.set(key, id);
    }
    await check(id, prefix);
    return id;
  }
  async function verify(g: DriveItem) {
    const item = await store.get(g.id);
    const dir = dirs.get(parent(norm(g.path)));
    if (
      !dir ||
      !item.parents ||
      item.parents.length !== 1 ||
      item.parents[0] !== dir ||
      !g.version ||
      item.version !== g.version ||
      norm(item.name) !== base(norm(g.path)) ||
      item.mimeType !== g.mimeType ||
      item.sha256Checksum?.toLowerCase() !== g.hash
    )
      throw changed();
    await check(dir, parent(norm(g.path)));
    return item;
  }
  async function vault() {
    const root = (await store.get('root')).id;
    let dir = state.vault ? await store.get(state.vault) : undefined;
    if (!dir) {
      dir = await store.create(
        root,
        'Cibo Drive 백업 · ' + data.binding.slice(0, 8),
        undefined,
        undefined,
        data.binding,
      );
      state.vault = dir.id;
      await persist(state);
    }
    if (
      dir.parents?.[0] !== root ||
      dir.mimeType !== folderMime ||
      !dir.ownedByMe ||
      dir.shared !== false ||
      dir.appProperties?.ciboBackup !== data.binding
    )
      throw deny();
    return dir.id;
  }
  async function backup(current: Stored, g: DriveItem) {
    phase('backup');
    if (!current.capabilities?.canCopy || !current.capabilities.canEdit)
      throw deny();
    if (!current.etag || !/^"[^"]+"$/.test(current.etag))
      throw new HttpError(409, '조건부 저장 불가 · 새 파일로 가져오세요.');
    const parentId = await vault();
    const saved = await store.create(
      parentId,
      alternate(current.name, '백업'),
      undefined,
      current.id,
      data.binding,
    );
    const copy = await store.get(saved.id);
    if (
      copy.parents?.[0] !== parentId ||
      copy.shared !== false ||
      !copy.ownedByMe ||
      copy.mimeType !== current.mimeType ||
      copy.sha256Checksum !== current.sha256Checksum ||
      copy.appProperties?.ciboBackup !== data.binding
    )
      throw changed();
    const verified = await verify(g);
    if (verified.etag !== current.etag) throw changed();
    state.backups = [
      {
        id: copy.id,
        path: norm(g.path),
        version: copy.version,
        hash: copy.sha256Checksum,
        at: new Date().toISOString(),
      },
      ...(state.backups ?? []),
    ];
    await persist(state);
  }
  async function run(c: Choice) {
    const { path, action } = c;
    await check(folder, '');
    if (action === 'unstage') {
      state.staged = state.staged?.filter((x) => x.path !== path);
      await persist(state);
      return;
    }
    if (action === 'restore') {
      const b = state.backups!.find((v) => v.id === path)!;
      requireIncluded(b.path);
      const dir = await vault(),
        file = await store.get(b.id);
      if (
        file.parents?.[0] !== dir ||
        file.version !== b.version ||
        file.sha256Checksum !== b.hash ||
        file.appProperties?.ciboBackup !== data.binding
      )
        throw changed();
      const dest = await directory(parent(b.path));
      const name = alternate(base(b.path), '복구');
      requireIncluded(parent(b.path) + name);
      if (await store.find(dest, name)) throw changed();
      const copy = await store.create(dest, name, undefined, file.id);
      if (
        copy.parents?.[0] !== dest ||
        copy.sha256Checksum !== b.hash ||
        copy.mimeType !== file.mimeType
      )
        throw changed();
      return name;
    }
    const row = planNow.rows.find((x) => x.path === path)!;
    const g = data.files.find((f) => f.id === row.driveId);
    const r = data.remote.find(
      (f) => norm(f.path) === (row.pairedPath ?? path),
    );
    const current = g ? await verify(g) : null;
    if (action === 'stage' || action === 'drivePath') {
      if (!current || !g) throw changed();
      const ext = office[current.mimeType]?.[0];
      const target =
        ext && !path.toLowerCase().endsWith(ext) ? path + ext : path;
      requireIncluded(target, g.folder);
      if (ext && target !== path && r) throw changed();
      if (
        target !== path &&
        data.remote.some((item) => norm(item.path) === target)
      )
        throw changed();
      state.staged = [
        ...(state.staged?.filter((x) => x.path !== path) ?? []),
        {
          path,
          id: g.id,
          folder: g.folder,
          version: g.version,
          from: row.pairedPath,
          target,
          etag: r?.etag,
        },
      ];
      await persist(state);
      return;
    }
    if (!r) throw changed();
    const destination = norm(r.path);
    requireIncluded(destination, r.folder);
    const name = base(destination);
    safe(name);
    if (r.folder) {
      await directory(destination + '/');
      return;
    }
    phase('reading');
    const bytes = await ctx.read(r);
    if (bytes.length !== r.size) throw changed();
    const expected = sha(bytes);
    if (
      action === 'svnPath' &&
      (!current?.capabilities?.canMoveItemWithinDrive || g?.hash !== expected)
    )
      throw deny();
    const dir = await directory(parent(destination));
    let saved: Stored;
    const reset = [path, destination];
    if (action === 'replace' || action === 'svnPath') {
      if (!current || !g) throw changed();
      if (!office[current.mimeType] && !current.sha256Checksum) throw changed();
      if (
        action === 'svnPath' &&
        (g.hash !== expected || (await store.find(dir, name)))
      )
        throw changed();
      await backup(current, g);
      await check(dir, parent(destination));
      if (action === 'svnPath' && (await store.find(dir, name)))
        throw changed();
      phase('saving');
      saved = await store.update(
        current,
        action === 'svnPath'
          ? { parent: dir, name }
          : {
              bytes,
              mime: office[current.mimeType]?.[1] ?? current.mimeType,
            },
      );
      if (
        saved.id !== current.id ||
        saved.parents?.[0] !== dir ||
        saved.name !== (action === 'replace' ? current.name : name)
      )
        throw changed();
    } else {
      const next = action === 'copy' ? alternate(name, 'SVN') : name;
      requireIncluded(parent(destination) + next);
      if (await store.find(dir, next)) throw changed();
      phase('saving');
      saved = await store.create(dir, next, bytes);
      if (saved.name !== next || saved.parents?.[0] !== dir) throw changed();
      if (saved.sha256Checksum?.toLowerCase() !== expected)
        throw new HttpError(409, '새 파일 검증 실패 · 원본 연결을 유지합니다.');
      if (action === 'copy' && g) {
        const old = state.aliases?.find((a) => a.path === path);
        state.aliases = [
          ...(state.aliases?.filter((a) => a.path !== path) ?? []),
          {
            id: saved.id,
            path,
            physical: parent(path) + next,
            kept: [...(old?.kept ?? []), g.id],
          },
        ];
      }
    }
    if (action === 'replace' && saved.version === current?.version)
      throw changed();
    if (action === 'svnPath')
      state.aliases = state.aliases?.filter((a) => a.id !== g?.id);
    if (
      !office[saved.mimeType] &&
      saved.sha256Checksum?.toLowerCase() !== expected
    )
      throw new HttpError(
        409,
        '저장 결과를 확인할 수 없습니다. 다시 비교하세요.',
      );
    state.staged = state.staged?.filter((x) => !reset.includes(x.path));
    await persist(state, reset);
    return saved.name;
  }
  state.generation = randomUUID();
  await persist(state);
  for (const c of choices) {
    phase(
      ['stage', 'drivePath', 'unstage'].includes(c.action)
        ? 'staging'
        : 'processing',
    );
    let stop = false;
    try {
      results.push({ ...c, ok: true, name: await run(c) });
    } catch (error) {
      results.push({
        ...c,
        ok: false,
        message:
          error instanceof HttpError
            ? error.message
            : '처리 결과를 확인할 수 없습니다. 다시 비교하세요.',
      });
      stop = !(error instanceof HttpError) || error.status >= 500;
    }
    ctx.report?.({
      phase:
        stop || results.length === choices.length ? 'finalizing' : 'processing',
      index: results.length,
      outcome: results.at(-1),
    });
    if (stop) break;
  }
  return results;
}
