// Exercise every migration branch without opening a database connection.
// Actual execution, upgrades and rollback are covered by check-migrations.sh.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {migrate} from '../../apps/api/dist/database.js';

const directory = new URL('../../apps/api/migrations/', import.meta.url);
const source = readFileSync(new URL('../migrate.psql', import.meta.url), 'utf8');
const files = readdirSync(directory).filter(file => file.endsWith('.sql')).sort();
const included = [...source.matchAll(/\\ir \.\.\/apps\/api\/migrations\/(\S+)/g)].map(m => m[1]);
assert.deepEqual(included, files);
const applied = [];
const bySQL = new Map(files.map(file => [readFileSync(new URL(file, directory),'utf8'), file]));
let checks = 0;
await migrate({connect: async () => ({
  release() {},
  async query(sql) {
    if (bySQL.has(sql)) applied.push(bySQL.get(sql));
    else if (/^SELECT (1 FROM pg_|to_regclass|atthasdef)/.test(sql)) {
      // EXISTS ignores the projection. A scalar to_regclass check needs no alias.
      const probe = sql.replace(/^SELECT 1 FROM pg_roles/, 'SELECT FROM pg_roles')
        .replace(/^SELECT (to_regclass\(.+\)) AS \w+$/, '$1');
      assert.ok(source.includes(probe), 'Missing schema probe: ' + sql);
      checks++;
    }
    if (sql.includes('SELECT relname FROM pg_class')) return {rows:[], rowCount:0};
    if (sql.includes('FROM pg_roles')) return {rows:[{}], rowCount:1};
    return {rows:[{}], rowCount:0};
  }
})});
assert.deepEqual(applied, included);
console.log('Migration order and probes:', applied.length, 'files,', checks, 'checks');
