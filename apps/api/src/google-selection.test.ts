import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applySelection,
  mappedFiles,
  plan,
  type SyncState,
} from './google-selection.js';
import { compareGoogleSvn, type DriveItem } from './google-svn-compare.js';
import {
  sha,
  folderMime,
  type Stored,
  type SyncStore,
  googleSyncStore,
} from './google-sync-store.js';
import { type SourceItem } from './svn-pull-source.js';

function fixture() {
  const objects = new Map<string, Stored>();
  let state: SyncState = {};
  let badBackup = false,
    denyEdit = false,
    writes = 0;
  const source = new Map<string, Buffer>();
  const add = (id: string, name: string, parent: string, body?: string) => {
    const entry: Stored = {
      id,
      name,
      parents: [parent],
      mimeType: body === undefined ? folderMime : 'application/octet-stream',
      version: '1',
      etag: '"1"',
      ownedByMe: true,
      shared: false,
      sha256Checksum: body === undefined ? undefined : sha(Buffer.from(body)),
      capabilities: {
        canCopy: true,
        canEdit: true,
        canMoveItemWithinDrive: true,
      },
    };
    objects.set(id, entry);
    return entry;
  };
  add('root', 'My Drive', '');
  add('work', 'Work', 'root');
  const store: SyncStore = {
    async get(id) {
      return structuredClone(objects.get(id)!);
    },
    async find(parent, name) {
      return [...objects.values()].find(
        (x) => x.parents?.[0] === parent && x.name === name,
      )?.id;
    },
    async create(parent, name, bytes, sourceId, tag) {
      writes++;
      const from = sourceId && objects.get(sourceId);
      const item = add('new' + writes, name, parent, bytes?.toString());
      if (from) {
        item.mimeType = from.mimeType;
        item.sha256Checksum = badBackup ? 'bad' : from.sha256Checksum;
      }
      if (tag) item.appProperties = { ciboBackup: tag };
      return structuredClone(item);
    },
    async update(file, change) {
      const item = objects.get(file.id)!;
      assert.equal(file.etag, item.etag);
      if (denyEdit) throw new Error('concurrent edit');
      writes++;
      if ('bytes' in change) item.sha256Checksum = sha(change.bytes);
      else {
        item.name = change.name;
        item.parents = [change.parent];
      }
      item.version = String(Number(item.version) + 1);
      item.etag = '"' + item.version + '"';
      return structuredClone(item);
    },
  };
  const build = async () => {
    const files: DriveItem[] = [];
    function walk(id: string, prefix: string) {
      for (const o of objects.values())
        if (o.parents?.[0] === id) {
          const path = prefix + o.name,
            folder = o.mimeType === folderMime;
          files.push({
            id: o.id,
            path,
            folder,
            size: folder ? null : 3,
            version: o.version,
            mimeType: o.mimeType,
            hash: o.sha256Checksum,
          });
          if (folder) walk(o.id, path + '/');
        }
    }
    walk('work', '');
    const remote: SourceItem[] = [...source].map(([path, bytes]) => ({
      path,
      etag: sha(bytes),
      size: bytes.length,
      folder: false,
    }));
    const read = async (r: SourceItem) => source.get(r.path)!;
    const { rows } = await compareGoogleSvn(
      mappedFiles(files, state),
      remote,
      [],
      read,
    );
    const data = { binding: 'test', files, remote, rows, state };
    const ctx = {
      data,
      store,
      folder: 'work',
      read,
      check: async (id: string) => {
        assert.ok(objects.has(id));
      },
      persist: async (next: SyncState) => {
        state = structuredClone(next);
      },
      writable: true,
    };
    const result = plan(data);
    return {
      result,
      apply: (
        choices: unknown[],
        snapshot = result.snapshot,
        writable = true,
      ) => applySelection({ ...ctx, writable }, { choices, snapshot }),
    };
  };
  return {
    objects,
    add,
    build,
    source,
    failBackup() {
      badBackup = true;
    },
    failEdit() {
      denyEdit = true;
    },
    get state() {
      return state;
    },
    get writes() {
      return writes;
    },
  };
}
test('selection imports only approved files, stages outgoing changes without publishing and rejects replay', async () => {
  const f = fixture();
  f.add('local', 'local.txt', 'work', 'out');
  f.source.set('pick.txt', Buffer.from('one'));
  f.source.set('hold.txt', Buffer.from('two'));
  const a = await f.build();
  const choices = [
    { path: 'pick.txt', action: 'receive' },
    { path: 'local.txt', action: 'stage' },
  ];
  await assert.rejects(a.apply(choices, undefined, false), /권한/);
  await assert.rejects(
    a.apply([{ path: '../other', action: 'receive' }]),
    /제외/,
  );
  assert.equal(f.writes, 0);
  const done = await a.apply(choices);
  assert.ok(done.every((x) => x.ok));
  assert.equal(f.writes, 1);
  assert.equal(f.state.staged?.[0].target, 'local.txt');
  const next = await f.build();
  await assert.rejects(next.apply(choices, a.result.snapshot), /변경/);
  assert.ok(![...f.objects.values()].some((x) => x.name === 'hold.txt'));
  assert.ok(!f.source.has('local.txt'));
});
test('replace backs up first and restore creates a sibling without overwriting the current version', async () => {
  const f = fixture(),
    file = f.add('local', 'a.txt', 'work', 'old');
  const other=f.add('second','second.txt','work','untouched');
  f.source.set('second.txt', Buffer.from('second update'));
  f.source.set('a.txt', Buffer.from('new'));
  const r = await (
    await f.build()
  ).apply([{ path: 'a.txt', action: 'replace' }]);
  assert.ok(r[0].ok);
  assert.equal(file.sha256Checksum, sha(Buffer.from('new')));
  assert.equal(file.id,'local');
  assert.equal(file.name,'a.txt');
  assert.equal(other.sha256Checksum,sha(Buffer.from('untouched')));
  assert.equal(other.version,'1');
  assert.equal(f.state.backups!.length,1);
  const b = f.state.backups![0];
  assert.equal(b.hash, sha(Buffer.from('old')));
  const restored = await (
    await f.build()
  ).apply([{ path: b.id, action: 'restore' }]);
  assert.ok(restored[0].ok);
  assert.equal(
    [...f.objects.values()].find((o) => o.name.includes('복구'))
      ?.sha256Checksum,
    b.hash,
  );
  assert.equal(file.sha256Checksum, sha(Buffer.from('new')));
});
test('failed backup, stale compare and changed target never overwrite originals', async () => {
  for (const reason of ['etag', 'concurrent', 'backup', 'version']) {
    const f = fixture(),
      file = f.add('local', 'a.txt', 'work', 'old');
    f.source.set('a.txt', Buffer.from('new'));
    const a = await f.build();
    if (reason === 'backup') f.failBackup();
    if (reason === 'concurrent') f.failEdit();
    if (reason === 'etag') file.etag = undefined;
    if (reason === 'version') file.version = '2';
    const result = await a.apply([{ path: 'a.txt', action: 'replace' }]);
    assert.equal(result[0].ok, false);
    assert.equal(file.sha256Checksum, sha(Buffer.from('old')));
  }
});
test('copy switches the binding to a new ID and preserves the existing file', async () => {
  const f = fixture(),
    file = f.add('local', 'a.txt', 'work', 'old');
  f.source.set('a.txt', Buffer.from('new'));
  await (await f.build()).apply([{ path: 'a.txt', action: 'copy' }]);
  assert.equal(file.sha256Checksum, sha(Buffer.from('old')));
  const next = await f.build();
  assert.equal(next.result.rows.length, 1);
  assert.equal(next.result.rows[0].status, 'same');
  assert.equal(next.result.rows[0].driveId, f.state.aliases![0].id);
  assert.notEqual(next.result.rows[0].driveId, file.id);
});
test('path choice stages an SVN rename or moves the Drive file after backup', async () => {
  const f = fixture(),
    file = f.add('local', 'renamed.txt', 'work', 'abc');
  f.source.set('original.txt', Buffer.from('abc'));
  const path = file.name;
  await (
    await f.build()
  ).apply([{ path, action: 'drivePath' }], undefined, false);
  assert.equal(f.writes, 0);
  assert.equal(f.state.staged?.[0].from, 'original.txt');
  assert.equal(f.state.staged?.[0].target, 'renamed.txt');
  const done = await (await f.build()).apply([{ path, action: 'svnPath' }]);
  assert.ok(done[0].ok);
  assert.equal(file.name, 'original.txt');
  assert.equal(f.state.backups?.length, 1);
  assert.equal(f.state.staged?.length, 0);
});
test('Drive adapter sends conditional headers and stops on precondition failure', async () => {
  const store = googleSyncStore(
    'fixture',
    AbortSignal.timeout(5000),
    async (input, init) => {
      assert.equal(new Headers(init?.headers).get('if-match'), '"v1"');
      assert.equal(init?.method, 'PATCH');
      assert.ok(String(input).startsWith('https://www.googleapis.com/'));
      return new Response(null, { status: 412 });
    },
  );
  const file = {
    id: 'a',
    name: 'a.txt',
    parents: ['p'],
    mimeType: 'text/plain',
    version: '1',
    etag: '"v1"',
  };
  await assert.rejects(
    store.update(file, { bytes: Buffer.from('original'), mime: 'text/plain' }),
    /변경/,
  );
  await assert.rejects(
    store.update(file, { parent: 'dest', name: 'b.txt' }),
    /변경/,
  );
});

import { ignoreMatcher, parseIgnore } from './google-ignore.js';
test('ignore rules apply to nested paths, extensions and entire subtrees', () => {
  const skip = ignoreMatcher(
    parseIgnore([
      '임시작업/',
      '*.tmp',
      '/root.txt',
      '자료/**/출력/*.bak',
      '~/test',
      '~$*',
      '임시작업/',
    ]),
  );
  assert.ok(skip('업무/임시작업/완성본.docx', false));
  assert.ok(skip('임시작업'.normalize('NFD'), true));
  assert.ok(!skip('임시작업', false));
  assert.ok(skip('root.txt', false));
  assert.ok(!skip('다른폴더/root.txt', false));
  assert.ok(skip('자료/A/B/출력/1.bak', false));
  assert.ok(skip('자료/출력/2.bak', false));
  assert.ok(skip('X/Y/report.tmp', false));
  assert.ok(skip('X/~$잠금.xlsx', false));
  assert.ok(!skip('X/report.tmp.xlsx', false));
  assert.ok(skip('X/.git/config', false));
  for (const rule of ['../work', 'x//y', '**', '*', 'a/b/../c', 'x\\z'])
    assert.throws(() => parseIgnore([rule]), /제외/);
});

test('ignore rules block direct execution and a single inaccessible file does not block independent items', async () => {
  const f = fixture();
  f.source.set('held.txt', Buffer.from('aaa'));
  f.source.set('ok.txt', Buffer.from('bbb'));
  f.state.ignore = ['held.txt'];
  const blocked = await f.build();
  await assert.rejects(
    blocked.apply([{ path: 'held.txt', action: 'receive' }]),
    /제외/,
  );
  assert.equal(f.writes, 0);
  f.state.ignore = [];
  const file = f.add('conflict', 'conflict.txt', 'work', 'old');
  file.capabilities!.canEdit = false;
  f.source.set('conflict.txt', Buffer.from('new'));
  const current = await f.build();
  const done = await current.apply([
    { path: 'conflict.txt', action: 'replace' },
    { path: 'ok.txt', action: 'receive' },
  ]);
  assert.deepEqual(
    done.map((r) => r.ok),
    [false, true],
  );
  assert.equal(file.sha256Checksum, sha(Buffer.from('old')));
});

test('renaming or moving across directories uses the actual target directory ID', async () => {
  const f = fixture();
  const dir = f.add('dest', 'approved', 'work');
  const file = f.add('file', 'draft.txt', 'work', 'abc');
  f.source.set('approved/final.txt', Buffer.from('abc'));
  const operation = await f.build();
  const result = await operation.apply([
    { path: 'draft.txt', action: 'svnPath' },
  ]);
  assert.ok(result[0].ok);
  assert.equal(file.parents?.[0], dir.id);
  assert.equal(file.name, 'final.txt');
  assert.equal(f.state.backups?.[0].path, 'draft.txt');
});

test('a changed or shared backup cannot be used to restore', async () => {
  const f = fixture();
  f.add('original', 'note.txt', 'work', 'old');
  f.source.set('note.txt', Buffer.from('new'));
  await (await f.build()).apply([{ path: 'note.txt', action: 'replace' }]);
  const b = f.state.backups![0];
  const backup = f.objects.get(b.id)!;
  const writes = f.writes;
  backup.version = 'changed';
  assert.equal(
    (await (await f.build()).apply([{ path: b.id, action: 'restore' }]))[0].ok,
    false,
  );
  backup.version = b.version;
  f.objects.get(f.state.vault!)!.shared = true;
  assert.equal(
    (await (await f.build()).apply([{ path: b.id, action: 'restore' }]))[0].ok,
    false,
  );
  assert.equal(f.writes, writes);
});

test('never act on a changed SVN revision or changed Drive version selected before the comparison refresh', async () => {
  const f = fixture();
  const file = f.add('local', 'local.txt', 'work', 'old');
  f.source.set('local.txt', Buffer.from('new'));
  const first = await f.build();
  file.version = '2';
  const second = await f.build();
  const work = [{ path: 'local.txt', action: 'replace' }];
  await assert.rejects(second.apply(work, first.result.snapshot), /변경/);
  f.source.set('local.txt', Buffer.from('xyz'));
  await assert.rejects(
    (await f.build()).apply(work, second.result.snapshot),
    /변경/,
  );
  assert.equal(f.writes, 0);
});

import { randomUUID } from 'node:crypto';
import { googleSyncTasks } from './google-sync-task.js';
test('background status is session scoped, handles partial completion and never replays a request', async () => {
  const tasks = googleSyncTasks();
  const scope = {
    drive: 'own',
    account: 'owner',
    root: 'root',
    binding: 'folder',
    session: 'session',
  };
  const id = randomUUID();
  const choices = [
    { path: 'one', action: 'stage' as const },
    { path: 'two', action: 'receive' as const },
  ];
  const body = { snapshot: 'd'.repeat(64), choices };
  let runs = 0;
  const run = async () => {
    runs++;
    return [
      { ...choices[0], ok: true },
      { ...choices[1], ok: false, message: '권한 확인' },
    ];
  };
  const task = tasks.start(scope, id, body, run);
  assert.equal(task.status, 'running');
  for (const key of Object.keys(scope))
    assert.equal(tasks.get({ ...scope, [key]: 'different' }), undefined);
  assert.throws(() => tasks.start(scope, randomUUID(), body, run), /진행 중/);
  assert.equal(tasks.start(scope, id, body, run), task);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(task.status, 'partial');
  assert.equal(task.results[1].message, '권한 확인');
  assert.equal(tasks.start(scope, id, body, run), task);
  assert.equal(runs, 1);
  const failed = tasks.start(scope, randomUUID(), body, async () => {
    throw Error('sensitive detail');
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(JSON.stringify(failed), /sensitive detail/);
});

import { commitPlan } from './google-commit-plan.js';
test('Google commit keeps folder moves atomic and protects ignored descendants and uncertain deletions', async () => {
  const remote = [
    { path: 'old', folder: true, etag: '', size: 0 },
    { path: 'old/file', folder: false, etag: 'v1', size: 1 },
  ];
  const baseline = remote.map((r) => ({
    ...r,
    id: r.path,
    hash: r.folder ? null : 'hash',
  }));
  const files = baseline.map((b) => ({
    ...b,
    path: b.path.replace('old', 'new'),
    version: '1',
    hash: b.hash ?? undefined,
  }));
  const plan = await commitPlan(
    files,
    remote,
    baseline,
    {},
    'root',
    async () => false,
  );
  assert.equal(plan.length, 2);
  assert.equal(plan[0].group, plan[1].group);
  assert.ok(plan.every((e) => !e.reason));
  const held = await commitPlan(
    files,
    remote,
    baseline,
    { ignore: ['/old/file'] },
    'root',
    async () => true,
  );
  assert.equal(held.length, 1);
  assert.ok(held[0].reason);
  const conflict = await commitPlan(
    files,
    [remote[0], { ...remote[1], etag: 'v2' }],
    baseline,
    {},
    'root',
    async () => false,
  );
  assert.ok(conflict.every((e) => e.reason));
  const missing = await commitPlan(
    [],
    remote,
    baseline,
    {},
    'root',
    async (id) => id === 'old',
  );
  assert.ok(missing.every((e) => e.reason));
  const deleted = await commitPlan(
    [],
    remote,
    baseline,
    {},
    'root',
    async () => true,
  );
  assert.equal(deleted.length, 2);
  assert.ok(deleted.every((e) => !e.reason && e.action === 'delete'));
});
test('Google commit excludes both sides of moves and uses a version-bound exported hash', async () => {
  const state: SyncState = {
    ignore: ['/source'],
    staged: [
      {
        id: 'doc',
        version: '1',
        path: 'report',
        target: 'report.docx',
        folder: false,
        from: 'source',
        etag: 'hash',
      },
    ],
  };
  const file = {
    id: 'doc',
    path: 'report',
    folder: false,
    version: '1',
    size: null,
    mimeType: 'application/vnd.google-apps.document',
    reason: 'Google 문서 변환 미지원',
  };
  assert.deepEqual(
    await commitPlan([file], [], [], state, 'root', async () => false),
    [],
  );
  state.exports = [
    {
      id: 'doc',
      version: '1',
      path: 'report.docx',
      physical: 'report',
      hash: 'verified',
      size: 9,
    },
  ];
  assert.equal(mappedFiles([file], state)[0].hash, 'verified');
  assert.equal(
    mappedFiles([{ ...file, version: '2' }], state)[0].hash,
    undefined,
  );
  const requests: string[] = [];
  const store = googleSyncStore(
    'token',
    new AbortController().signal,
    async (input) => {
      requests.push(String(input));
      return new Response('fixture');
    },
  );
  assert.equal(
    (await store.readForCommit('doc', 'application/test')).toString(),
    'fixture',
  );
  assert.match(requests[0], /doc\/export\?mimeType=application%2Ftest/);
  await store.readForCommit('doc');
  assert.match(requests[1], /doc\?alt=media/);
});
