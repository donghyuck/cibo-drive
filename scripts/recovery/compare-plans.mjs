// Replay the reference worker's scheduling decisions without invoking backup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tick } from './server-worker.mjs';

const binary = process.argv[2] ?? 'apps/rust-api/target/release/cibo-rust-api';
const root = await mkdtemp(join(tmpdir(), 'cibo-plan-'));
const status = join(root, 'status/latest.json');
const base = { enabled:true, frequency:'daily', time:'03:00', weekday:1, changedAt:'2026-11-28T00:00:00Z' };
const start = Date.parse('2026-11-29T18:00:00Z');
const cases = [], results = [];
async function compare(minutes, state = {}, manual = false, policy = base) {
  const now = start + minutes * 60000;
  await writeFile(join(root, 'policy.json'), JSON.stringify(policy));
  await writeFile(status, JSON.stringify(state));
  if (manual) await writeFile(join(root, 'requested'), '');
  let expected = null;
  await tick(root, now, async () => {
    const {trigger, scheduled = null} = JSON.parse(await readFile(status, 'utf8'));
    expected = {trigger, scheduled};
  });
  cases.push({state, manual, policy, now:new Date(now).toISOString()});
  results.push(expected);
}
try {
  await mkdir(join(root, 'status'));
  for (const frequency of ['daily','weekly']) {
    for (const minute of [-1,0,1,1440,10079,10080]) {
      await compare(minute, {}, false, {...base, frequency});
    }
  }
  const slot = new Date(start).toISOString();
  for (const attempts of [1,2,3]) {
    const scheduled = {slot, startedAt:slot, attempts, outcome:'failed'};
    for (const minute of [14,15,30]) {
      await compare(minute, {scheduled});
      await compare(minute, {scheduled}, true);
    }
    await compare(30, {...scheduled, trigger:'manual', lastSuccess:slot});
    await compare(30, {scheduled:{...scheduled, outcome:'success'}}, true);
  }
  await compare(1, {}, true, {...base, enabled:false});
  await compare(1, {}, false, {...base, changedAt:new Date(start+1000).toISOString()});
  const [command, ...args] = binary === '--docker'
    ? ['docker', 'run', '--rm', '-i', '--network', 'none', '--mount',
       'type=volume,source=cibo-mac-debug-v1,target=/cache,readonly',
       'cibo-rust-mac:local', '/cache/debug/cibo-rust-api']
    : [binary];
  const actual = JSON.parse(execFileSync(command, [...args, '--backup-plan'], {
    input:JSON.stringify(cases), encoding:'utf8', timeout:30000,
  }));
  assert.equal(actual.length, results.length);
  results.forEach((expected, i) => assert.deepEqual(actual[i], expected, JSON.stringify(cases[i])));
  // Replay native decisions through the worker. No real archive command is used.
  for (const [i, input] of cases.entries()) {
    await writeFile(join(root, 'policy.json'), JSON.stringify(input.policy));
    await writeFile(status, JSON.stringify(input.state));
    if (input.manual) await writeFile(join(root, 'requested'), '');
    let runs = 0;
    await tick(root, Date.parse(input.now), async () => { runs++; }, request => {
      assert.deepEqual(request, input);
      return actual[i];
    });
    assert.equal(runs, results[i] ? 1 : 0);
    const saved = JSON.parse(await readFile(status, 'utf8'));
    if (!results[i]) assert.deepEqual(saved, input.state);
    else {
      assert.equal(saved.outcome, 'success');
      assert.equal(saved.trigger, results[i].trigger);
      const scheduled = structuredClone(results[i].scheduled);
      if (saved.trigger === 'scheduled') scheduled.outcome = 'success';
      assert.deepEqual(saved.scheduled ?? null, scheduled);
    }
  }
  console.log('Backup scheduling parity:', cases.length, 'cases');
} finally {
  await rm(root, {recursive:true, force:true});
}
