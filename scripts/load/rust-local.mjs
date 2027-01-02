// Use only the checked-in Compose fixture. Never import the user's .env.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { migrate } from '../../apps/api/dist/database.js';

const env = parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));
const url = new URL(env.DATABASE_URL);
assert.equal(url.protocol, 'postgresql:');
assert.equal(url.host, '127.0.0.1:54329');
assert.equal(url.pathname, '/cibo');
assert.equal(url.search, '');
assert.equal(env.S3_ENDPOINT, 'http://127.0.0.1:8333');
const schema = 'bench_' + randomUUID().replaceAll('-', '');
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1,
  connectionTimeoutMillis: 5000, options: '-c search_path=' + schema });
let created = false;
let child, closed;
try {
  await db.query('CREATE SCHEMA ' + schema);
  created = true;
  await migrate(db);
  await migrate(db); // A restart must also work with an existing schema.
  child = spawn('apps/rust-api/target/release/cibo-rust-api', ['--rehearse'], {
    env: { ...env, CIBO_FIXTURE: 'isolated', CIBO_SCHEMA: schema },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const ready = once(lines, 'line', { signal: AbortSignal.timeout(15000) });
  const [line] = await Promise.race([ready, closed.then(() => { throw Error('Rust exited before readiness'); })]);
  assert.match(line, /^READY http:\/\/127\.0\.0\.1:\d+\/api\/$/);
  const base = line.slice(6);
  for (const [path, expected] of [['/healthz', 200], ['/api/me', 401]]) {
    const response = await fetch(new URL(path, base), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    await response.text();
    assert.equal(response.status, expected, path);
  }
  console.log('Rust startup, repeat migration and unauthenticated session checks passed');
} finally {
  try {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await closed; } finally { clearTimeout(timer); }
    }
  } finally {
    try { if (created) await db.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await db.end(); }
  }
}
