// Test-only launcher. Never forward the host's credentials or provider settings.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {command, pgEnv} from '../recovery/state.mjs';

const schemaName = /^bench_[a-f0-9]{32}$/;
function local(url, protocol) {
  const u = new URL(url);
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.protocol, protocol);
  assert.ok(!u.search && !u.hash);
}

export async function migrateFixture(url, schema) {
  local(url, 'postgresql:');
  assert.match(schema, schemaName);
  const sql = fileURLToPath(new URL('../migrate.psql', import.meta.url));
  await command('psql', ['-X','-q','-v','ON_ERROR_STOP=1','-f',sql],
    {...pgEnv(url), PGOPTIONS:'-c search_path=' + schema});
}

export async function launchRust({url, schema, stores, reviewer, recovery = false}) {
  local(url, 'postgresql:');
  assert.match(schema, schemaName);
  const env = {CIBO_FIXTURE:'isolated', CIBO_SCHEMA:schema, DATABASE_URL:url};
  if (recovery) env.CIBO_STORAGE_BINDING_MODE = 'recovery';
  for (const [id,store] of stores) {
    assert.ok(Number.isSafeInteger(id) && id > 0);
    local(store.endpoint, 'http:');
    const prefix = id === 1 ? 'S3_' : 'CIBO_STORAGE_' + id + '_S3_';
    for (const [name,value] of Object.entries({ENDPOINT:store.endpoint, REGION:store.region,
      BUCKET:store.bucket, ACCESS_KEY_ID:store.access, SECRET_ACCESS_KEY:store.secret})) {
      assert.ok(value, 'missing local fixture field ' + name);
      env[prefix+name] = value;
    }
  }
  assert.ok(env.S3_BUCKET);
  if (reviewer) {
    assert.match(reviewer, /^[a-f0-9]{64}$/);
    env.CIBO_ATLAS_VERIFIER = reviewer;
  }
  const binary = fileURLToPath(new URL('../../apps/rust-api/target/release/cibo-rust-api', import.meta.url));
  const child = spawn(binary, ['--rehearse'], {env, stdio:['ignore','pipe','inherit']});
  const closed = once(child, 'close');
  async function stop() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  try {
    const output = createInterface({input:child.stdout});
    const [line] = await Promise.race([
      once(output,'line',{signal:AbortSignal.timeout(15000)}),
      closed.then(() => { throw Error('Rust exited before readiness'); }),
    ]);
    assert.match(line, /^READY http:\/\/127\.0\.0\.1:\d+\/api\/$/);
    return {base:line.slice(6), stop, closed};
  } catch (error) {
    await stop();
    throw error;
  }
}
