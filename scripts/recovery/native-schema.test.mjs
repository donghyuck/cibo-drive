import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {tables} from './state.mjs';

test('native backup tracks every reference digest and temporary-data exclusion', () => {
  const native = JSON.parse(readFileSync(new URL('../../apps/rust-api/src/workers/backup/schema.json', import.meta.url)));
  const reference = readFileSync(new URL('backup.mjs', import.meta.url), 'utf8');
  const excluded = [...reference.matchAll(/--exclude-table-data=public\.(\w+)/g)].map(m => m[1]);
  assert.deepEqual(native.tables, tables);
  assert.deepEqual(native.exclude, excluded);
  assert.equal(new Set([...native.exclude, ...Object.keys(tables)]).size,
    native.exclude.length + Object.keys(tables).length);
});

import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('local Rust worker publishes only after a snapshot and runs coverage without Node', t => {
  const root = mkdtempSync(join(tmpdir(), 'native-worker-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const bin = join(root, 'bin');
  const archives = join(root, 'archives');
  const recipients = join(root, 'recipients');
  const coverage = join(root, 'coverage');
  mkdirSync(bin);
  writeFileSync(recipients,'fixture');
  const tool = (name, body) => writeFileSync(join(bin,name), '#!/bin/sh\nset -eu\n'+body, {mode:0o700});
  tool('node', 'exit 99');
  tool('age', 'cat > "$4"');
  tool('cibo-rust-api', `case "$1" in
    --backup-snapshot)
      mkdir -p "$2/objects"
      echo '{}' > "$2/manifest.json"
      echo fixture > "$2/database.dump"
      test "$FAIL" = no ;;
    --backup-coverage)
      test -s "$2"
      mkdir -p "$3"
      echo "$4" > "$3/record" ;;
    *) exit 1 ;;
  esac`);
  const run = fail => execFileSync('bash',
    ['scripts/recovery/run-scheduled-backup.sh','-',archives,recipients,'7'],
    {stdio:'pipe',env:{PATH:bin+':'+process.env.PATH, CIBO_NATIVE_BACKUP:'true',
      CIBO_BACKUP_COVERAGE_DIR:coverage, FAIL:fail}});
  assert.throws(() => run('yes'));
  assert.deepEqual(readdirSync(archives), []);
  run('no');
  const files = readdirSync(archives);
  assert.equal(files.length,1);
  assert.equal(readFileSync(join(coverage,'record'),'utf8').trim(),files[0]);
});
