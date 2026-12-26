import { scanInventory } from './inventory-queue.js';
import { summarize } from './google-svn-review.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { HttpError } from './drive-db.js';
import { compareGoogleSvn } from './google-svn-compare.js';
import { maxFileBytes } from './svn-pull-source.js';

const drive = (contents: string, path = '요구사항.xlsx') => ({
  id: 'g-' + path,
  path,
  folder: false,
  size: Buffer.byteLength(contents),
  hash: createHash('sha256').update(contents).digest('hex'),
});
const source = (contents: string, path = '요구사항.xlsx') => ({
  path,
  size: Buffer.byteLength(contents),
  etag: contents,
  folder: false,
});
const read = async (item: { etag: string }) => Buffer.from(item.etag);
const noRead = async (): Promise<Buffer> =>
  assert.fail('unexpected SVN download');

test('initial nonempty folder distinguishes matching bytes, different contents and one-sided paths', async () => {
  const result = await compareGoogleSvn(
    [drive('old'), drive('c', 'g'), drive('one', 'x')],
    [source('old'), source('s', 's'), source('two', 'x')],
    [],
    read,
  );
  assert.deepEqual(
    result.rows.map((r) => r.status),
    ['send', 'receive', 'check', 'same'],
  );
  assert.equal(result.baseline.length, 1);
  assert.equal(result.rows[2].reason, '내용 다름');
});
test('only a verified match establishes or advances the baseline', async () => {
  const { baseline } = await compareGoogleSvn(
    [drive('a')],
    [source('a')],
    [],
    read,
  );
  for (const [local, server, status] of [
    ['a', 'a', 'same'],
    ['b', 'a', 'send'],
    ['a', 'b', 'receive'],
    ['b', 'c', 'check'],
    ['b', 'b', 'same'],
  ]) {
    const result = await compareGoogleSvn(
      [drive(local)],
      [source(server)],
      baseline,
      server === 'a' ? noRead : read,
    );
    assert.equal(result.rows[0].status, status);
    if (status !== 'same') assert.deepEqual(result.baseline, baseline);
    else assert.equal(result.baseline[0].hash, drive(local).hash);
  }
  assert.equal(
    (await compareGoogleSvn([], [source('a')], baseline, noRead)).rows[0]
      .status,
    'check',
  );
  assert.equal(
    (await compareGoogleSvn([drive('a')], [], baseline, noRead)).rows[0].status,
    'check',
  );
});
test('ambiguous names, folder type mismatch, unsupported documents and missing permissions cannot be synchronized', async () => {
  const a = drive('a', '보고서');
  const result = await compareGoogleSvn(
    [
      a,
      { ...a, id: 'second', path: a.path.normalize('NFD') },
      { ...drive('a', 'private'), reason: '권한 부족' },
      drive('a', 'mismatch'),
      { ...drive('', 'doc'), reason: 'Google 문서 변환 미지원' },
    ],
    [{ ...source('', 'mismatch'), folder: true }, source('a', 'mismatch/a')],
    [],
    noRead,
  );
  assert.equal(result.rows.length, 5);
  assert.ok(result.rows.every((r) => r.status === 'check'));
  assert.deepEqual(result.baseline, []);
});
test('comparison limits, denied content and changes while reading never produce false matches', async () => {
  const local = drive('a'),
    svn = source('a');
  const big = maxFileBytes + 1;
  assert.equal(
    (
      await compareGoogleSvn(
        [{ ...local, size: big }],
        [{ ...svn, size: big }],
        [],
        noRead,
      )
    ).rows[0].status,
    'check',
  );
  assert.equal(
    (
      await compareGoogleSvn([local], [svn], [], async () => {
        throw new HttpError(422, 'denied');
      })
    ).rows[0].status,
    'check',
  );
  await assert.rejects(
    compareGoogleSvn([local], [svn], [], async () => Buffer.alloc(0)),
    /변경/,
  );
});

test('moves and renamed Drive IDs do not turn into add or delete suggestions', async () => {
  const local = drive('a'),
    svn = source('a');
  const { baseline } = await compareGoogleSvn([local], [svn], [], read);
  const { rows } = await compareGoogleSvn(
    [{ ...local, path: 'moved.xlsx' }],
    [svn],
    baseline,
    noRead,
  );
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.status === 'check'));
  assert.ok(rows.every((row) => row.recommendation?.action === 'drivePath'));
});

test('MCP prioritizes 2 related changes, pages the remaining 98 and rejects drift', async () => {
  const { rows } = await compareGoogleSvn(
    Array.from({ length: 100 }, (_, n) =>
      drive('x', (n < 2 ? '일정' : '기타') + '/' + n + '.xlsx'),
    ),
    [],
    [],
    noRead,
  );
  const args = { bindingId: 'test', focus: ['일정'.normalize('NFD')] };
  let page = summarize(rows, args);
  assert.equal(page.totalChanges, 100);
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((item) => item.relevant));
  const paths = page.items.map((item) => item.path);
  while (page.nextOffset !== null) {
    page = summarize(rows, {
      ...args,
      snapshot: page.snapshot,
      offset: page.nextOffset,
    });
    assert.ok(page.items.every((item) => !item.relevant));
    paths.push(...page.items.map((item) => item.path));
  }
  assert.equal(paths.length, 100);
  assert.equal(new Set(paths).size, 100);
  assert.throws(
    () =>
      summarize(rows.slice(1), { ...args, snapshot: page.snapshot, offset: 2 }),
    HttpError,
  );
});

test('pair only verified content across folders and names, in both UI and focused review', async () => {
  const { rows, baseline } = await compareGoogleSvn(
    [
      drive('one', 'A/report'),
      drive('two', 'A/new'),
      drive('abc', 'B/new'),
      drive('def', 'unrelated'),
    ],
    [
      source('one', 'B/report'),
      source('two', 'A/old'),
      source('abc', 'C/old'),
      source('ghi', 'other'),
    ],
    [],
    read,
  );
  assert.equal(baseline.length, 0);
  assert.equal(rows.filter((r) => r.status === 'check').length, 6);
  assert.equal(rows.find((r) => r.path === 'A/report')?.pairedPath, 'B/report');
  assert.match(rows.find((r) => r.path === 'A/new')!.reason, /이름 변경/);
  assert.match(
    rows.find((r) => r.path === 'B/new')!.reason,
    /이동 및 이름 변경/,
  );
  assert.equal(rows.find((r) => r.path === 'other')?.status, 'receive');
  const focused = summarize(rows, { bindingId: 'test', focus: ['C/old'] });
  assert.equal(focused.related, 2);
  assert.deepEqual(focused.items.map((i) => i.side).sort(), ['google', 'svn']);
});

test('ambiguous, empty and unreadable moves never acquire a counterpart', async () => {
  for (const [files, remote] of [
    [[drive('x', 'x'), drive('x', 'y')], [source('x', 'z')]],
    [[drive('x', 'x')], [source('x', 'y'), source('x', 'z')]],
    [[drive('', 'x')], [source('', 'y')]],
  ] as const) {
    const { rows } = await compareGoogleSvn([...files], [...remote], [], read);
    assert.ok(rows.every((r) => r.status === 'check' && !r.pairedPath));
  }
  const denied = await compareGoogleSvn(
    [drive('x', 'x')],
    [source('x', 'y')],
    [],
    async () => {
      throw new HttpError(422, 'restricted');
    },
  );
  assert.ok(denied.rows.every((r) => r.status === 'check' && !r.pairedPath));
});

test('server cache shares hashes without turning first-contact conflicts into a baseline', async () => {
  const files = [
    drive('abc', 'one'),
    drive('aaa', 'two'),
    drive('ccc', 'move'),
  ];
  const remote = [
    source('xyz', 'one'),
    source('yyy', 'two'),
    source('ccc', 'old'),
  ];
  const first = await compareGoogleSvn(files, remote, [], read);
  assert.equal(first.hashes.size, 3);
  assert.deepEqual(first.baseline, []);
  const again = await compareGoogleSvn(files, remote, [], noRead, first.hashes);
  assert.deepEqual(again.rows, first.rows);
  const driveOnly = await compareGoogleSvn(
    [drive('xyz', 'one'), ...files.slice(1)],
    remote,
    [],
    noRead,
    again.hashes,
  );
  assert.equal(driveOnly.rows.find((r) => r.path === 'one')?.status, 'same');
  const fetched: string[] = [];
  const changed = await compareGoogleSvn(
    files,
    [remote[0], source('aaa', 'two'), remote[2]],
    [],
    async (r) => {
      fetched.push(r.path);
      return read(r);
    },
    again.hashes,
  );
  assert.deepEqual(fetched, ['two']);
  assert.equal(changed.rows.find((r) => r.path === 'two')?.status, 'same');
  const deleted = await compareGoogleSvn(files, [], [], noRead, changed.hashes);
  assert.equal(deleted.hashes.size, 0);
});

test('paths, sizes and strong versions are required for reuse', async () => {
  const initial = await compareGoogleSvn([drive('a')], [source('a')], [], read);
  let reads = 0;
  for (const candidate of [
    source('a', 'renamed'),
    { ...source('a'), size: 2 },
    { ...source('a'), etag: 'W/"1"' },
    { ...source('a'), etag: '' },
  ]) {
    const local = drive('b'.repeat(candidate.size), candidate.path);
    const result = await compareGoogleSvn(
      [local],
      [candidate],
      [],
      async (item) => {
        reads++;
        return Buffer.alloc(item.size);
      },
      initial.hashes,
    );
    assert.equal(result.rows[0].status, 'check');
    if (!candidate.etag || candidate.etag.startsWith('W/'))
      assert.equal(result.hashes.size, 0);
  }
  assert.equal(reads, 4);
});

import { googleDrive, type DriveScan } from './google-drive.js';
test('changes re-list both parents of a move, handle removals, ignore outsiders and recover expired cursors', async () => {
  const folder = 'application/vnd.google-apps.folder';
  const root = {
    id: 'root',
    trashed: false,
    name: 'Root',
    mimeType: folder,
    capabilities: { canListChildren: true },
  };
  const a = { ...root, id: 'a', name: 'A', parents: ['root'] },
    b = { ...a, id: 'b', name: 'B' };
  const file = {
    id: 'file',
    trashed: false,
    name: 'report',
    parents: ['a'],
    mimeType: 'text/plain',
    size: '1',
    capabilities: { canDownload: true },
  };
  let present = true,
    expired = false,
    denied = false;
  let changes: object[] = [],
    lists: string[] = [];
  const api = googleDrive('', '', '', async (input) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/files/root'))
      return denied ? new Response(null, { status: 403 }) : Response.json(root);
    if (u.pathname.endsWith('/startPageToken'))
      return Response.json({ startPageToken: 'initial' });
    if (u.pathname.endsWith('/changes')) {
      if (expired) return new Response(null, { status: 410 });
      assert.equal(u.searchParams.get('includeRemoved'), 'true');
      if (u.searchParams.get('pageToken') !== 'second')
        return Response.json({
          changes: [{ fileId: 'outside', file: { parents: ['elsewhere'] } }],
          nextPageToken: 'second',
        });
      return Response.json({ changes, newStartPageToken: 'next' });
    }
    const parent = u.searchParams.get('q')!.split("'")[1];
    lists.push(parent);
    return Response.json({
      files:
        parent === 'root'
          ? [a, b]
          : present && file.parents[0] === parent
            ? [file]
            : [],
    });
  }).browser('fixture');
  let previous: DriveScan['next'];
  async function scan(expected: string[]) {
    lists = [];
    const state: DriveScan = { previous };
    const result = await api.inventory('root', 'root', state);
    assert.deepEqual(lists.sort(), expected);
    previous = state.next;
    return result.find((x) => x.id === 'file')?.path;
  }
  assert.equal(await scan(['a', 'b', 'root']), 'A/report');
  assert.equal(await scan([]), 'A/report');
  file.name = 'updated';
  changes = [{ fileId: 'file', file: { parents: ['a'] } }];
  assert.equal(await scan(['a']), 'A/updated');
  file.parents = ['b'];
  changes = [{ fileId: 'file', file: { parents: ['b'] } }];
  assert.equal(await scan(['a', 'b']), 'B/updated');
  changes = [{ fileId: 'file', removed: true }];
  present = false;
  assert.equal(await scan(['b']), undefined);
  present = true;
  changes = [{ fileId: 'file', file: { parents: ['b'] } }];
  assert.equal(await scan(['b']), 'B/updated');
  b.name = 'New';
  changes = [{ fileId: 'b', file: { parents: ['root'] } }];
  assert.equal(await scan(['a', 'b', 'root']), 'New/updated');
  expired = true;
  assert.equal(await scan(['a', 'b', 'root']), 'New/updated');
  assert.equal(previous, undefined);
  denied = true;
  await assert.rejects(scan([]), /권한/);
});

test('recommendations distinguish SVN path changes from new conflicts and duplicates', async () => {
  const { baseline } = await compareGoogleSvn(
    [drive('a', 'old')],
    [source('a', 'old')],
    [],
    read,
  );
  const moved = await compareGoogleSvn(
    [drive('a', 'old')],
    [source('a', 'new')],
    baseline,
    read,
  );
  assert.ok(moved.rows.every((r) => r.recommendation?.action === 'svnPath'));
  assert.match(moved.rows[0].recommendation!.reason, /SVN 경로만/);
  const mismatch = await compareGoogleSvn(
    [drive('b', 'old')],
    [source('c', 'old')],
    baseline,
    read,
  );
  assert.equal(mismatch.rows[0].recommendation?.action, 'copy');
  const unknown = await compareGoogleSvn(
    [drive('a', 'a')],
    [source('a', 'b')],
    [],
    read,
  );
  assert.match(unknown.rows[0].recommendation!.reason, /확인되지/);
  const duplicate = await compareGoogleSvn(
    [drive('a', 'x'), drive('a', 'y')],
    [source('a', 'z')],
    [],
    read,
  );
  assert.ok(
    duplicate.rows.every((r) => r.recommendation && !r.recommendation.action),
  );
});


test('inventory fills an open slot before the slow sibling finishes', async () => {
  const queue = ['root'];
  const slow = Promise.withResolvers<void>();
  const visited: string[] = [];
  let active = 0, peak = 0;
  const work = scanInventory(queue, 2, async name => {
    peak = Math.max(peak, ++active);
    visited.push(name);
    if (name === 'root') queue.push('slow', 'fast');
    if (name === 'fast') queue.push('child');
    if (name === 'slow') await slow.promise;
    active--;
  });
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = [...visited];
  slow.resolve();
  await work;
  assert.equal(peak, 2);
  assert.deepEqual(beforeRelease, ['root', 'slow', 'fast', 'child']);
});

test('inventory stops scheduling on failure and preserves serial traversal', async () => {
  const visited: number[] = [];
  await assert.rejects(scanInventory([1, 2, 3], 1, async n => {
    visited.push(n);
    if (n === 2) throw Error('revoked');
  }), /revoked/);
  assert.deepEqual(visited, [1, 2]);
});
