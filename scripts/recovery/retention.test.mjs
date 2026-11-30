import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  writeFile,
  utimes,
  readdir,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('retention removes only expired archives after a successful publication', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-retention-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const archives = join(dir, 'archives');
  await mkdir(bin);
  await mkdir(archives);
  await writeFile(
    join(bin, 'node'),
    '#!/bin/sh\nmkdir -p "$2/objects"\necho test > "$2/manifest.json"\ntouch "$2/database.dump"\n',
    { mode: 0o700 },
  );
  await writeFile(
    join(bin, 'age'),
    '#!/bin/sh\ncat > "$4"\ntest "$FAIL_BACKUP" != yes\n',
    { mode: 0o700 },
  );
  const recipients = join(dir, 'recipients');
  await writeFile(recipients, 'fixture');
  const old = 'cibo-20260101T000000Z.tar.gz.age';
  const recent = 'cibo-20260102T000000Z.tar.gz.age';
  for (const [name, days] of [
    [old, 8],
    [recent, 6],
    ['unrelated.age', 20],
  ]) {
    const path = join(archives, name);
    await writeFile(path, 'fixture');
    const mtime = new Date(Date.now() - days * 86400000);
    await utimes(path, mtime, mtime);
  }
  const run = (fail) =>
    execFileSync(
      'bash',
      [
        'scripts/recovery/run-scheduled-backup.sh',
        '-',
        archives,
        recipients,
        '7',
      ],
      {
        env: {
          ...process.env,
          PATH: bin + ':' + process.env.PATH,
          FAIL_BACKUP: fail ? 'yes' : 'no',
        },
        stdio: 'pipe',
      },
    );
  assert.throws(() => run(true));
  assert.deepEqual(
    (await readdir(archives)).sort(),
    [old, recent, 'unrelated.age'].sort(),
  );
  run(false);
  const files = await readdir(archives);
  assert.equal(files.length, 3);
  assert.ok(
    !files.includes(old) &&
      files.includes(recent) &&
      files.includes('unrelated.age'),
  );
});

import { symlink, stat, readFile } from 'node:fs/promises';
import { refreshArchives } from './archive-management.mjs';

test('explicit deletion is confined to the named regular archive', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = join(dir, 'settings'),
    archives = join(dir, 'archives');
  await mkdir(join(settings, 'status'), { recursive: true });
  await mkdir(archives);
  const target = 'cibo-20260101T000000Z.tar.gz.age',
    keep = 'cibo-20260102T000000Z.tar.gz.age';
  const alias = 'cibo-20260103T000000Z.tar.gz.age';
  await writeFile(join(archives, target), 'test');
  await writeFile(join(archives, keep), 'keep');
  await symlink(join(archives, keep), join(archives, alias));
  await writeFile(join(settings, 'delete-' + target), '');
  await refreshArchives(settings, archives);
  assert.deepEqual((await readdir(archives)).sort(), [keep, alias]);
  const status = async () =>
    JSON.parse(
      await readFile(join(settings, 'status', 'archives.json'), 'utf8'),
    );
  assert.deepEqual(
    (await status()).files.map((f) => f.name),
    [keep],
  );
  assert.equal((await status()).lastDeletion.outcome, 'deleted');
  await writeFile(join(settings, 'delete-' + alias), '');
  await refreshArchives(settings, archives);
  assert.equal((await status()).lastDeletion.outcome, 'failed');
  assert.ok((await stat(join(archives, keep))).isFile());
});
