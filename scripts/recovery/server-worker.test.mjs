import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueSlot } from './server-worker.mjs';

test('KST schedules catch up only on slots since the last policy change', () => {
  const policy = {
    enabled: true,
    frequency: 'daily',
    time: '03:00',
    weekday: 1,
    changedAt: '2026-11-29T18:01:00Z',
  };
  assert.equal(dueSlot(policy, Date.parse('2026-11-30T17:59:59Z')), null);
  assert.equal(
    dueSlot(policy, Date.parse('2026-11-30T18:00:00Z')),
    '2026-11-30T18:00:00.000Z',
  );
  policy.frequency = 'weekly';
  assert.equal(
    dueSlot(policy, Date.parse('2026-12-06T18:00:00Z')),
    '2026-12-06T18:00:00.000Z',
  );
  policy.enabled = false;
  assert.equal(dueSlot(policy, Date.parse('2026-12-06T18:00:00Z')), null);
});

import { tick } from './server-worker.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'backup-schedule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'status'));
  await writeFile(
    join(dir, 'policy.json'),
    JSON.stringify({
      enabled: true,
      frequency: 'daily',
      time: '03:00',
      changedAt: '2026-11-28T00:00:00Z',
    }),
  );
  const status = join(dir, 'status/latest.json');
  const start = Date.parse('2026-11-30T18:00:00Z');
  let runs = 0;
  return {
    status,
    state: async () => JSON.parse(await readFile(status, 'utf8')),
    manual: () => writeFile(join(dir, 'requested'), ''),
    step: async (minutes, fail = false) => {
      await tick(dir, start + minutes * 60000, async () => {
        runs++;
        if (fail) throw new Error('simulated backup failure');
      });
      return runs;
    },
  };
}

test('manual failure cannot retry an already successful slot', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.step(0), 1);
  const first = await f.state();
  await f.manual();
  assert.equal(await f.step(1, true), 2);
  const failed = await f.state();
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.lastSuccess, first.lastSuccess);
  assert.deepEqual(failed.scheduled, first.scheduled);
  assert.equal(await f.step(17), 2);
  assert.equal(await f.step(1440), 3);
});

test('manual runs do not reset scheduled retry timing or exhaust its retry budget', async (t) => {
  const f = await fixture(t);
  await f.step(0, true);
  await f.manual();
  await f.step(10);
  assert.equal(await f.step(14), 2);
  assert.equal(await f.step(15, true), 3);
  assert.equal(await f.step(30, true), 4);
  assert.equal(await f.step(46), 4);
  assert.equal((await f.state()).scheduled.attempts, 3);
});

test('upgrade recognizes a completed legacy slot after manual failure', async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.status,
    JSON.stringify({
      trigger: 'manual',
      slot: '2026-11-30T18:00:00Z',
      attempts: 2,
      startedAt: '2026-11-30T18:03:00Z',
      outcome: 'failed',
      lastSuccess: '2026-11-30T18:01:00Z',
    }),
  );
  assert.equal(await f.step(20), 0);
  assert.equal(await f.step(1440), 1);
});

test('worker persists a scheduled plan and consumes a simultaneous manual request once', async t => {
  const f = await fixture(t);
  const settings = join(f.status, '../..');
  const start = '2026-11-30T18:00:00.000Z';
  await f.manual();
  const decision = { trigger:'scheduled', scheduled:{
    slot:start, attempts:1, startedAt:start, outcome:'running',
  }};
  let runs = 0;
  await tick(settings, Date.parse(start), async days => {
    assert.equal(days, 14);
    assert.deepEqual((await f.state()).scheduled, decision.scheduled);
    runs++;
  }, input => {
    assert.equal(input.now, start);
    assert.equal(input.manual, true);
    return structuredClone(decision);
  });
  assert.equal(runs, 1);
  assert.equal((await f.state()).scheduled.outcome, 'success');
  assert.equal(await f.step(1), 0);
});

test('planner errors leave the request available without starting a backup', async t => {
  const f = await fixture(t);
  await f.manual();
  const settings = join(f.status, '../..');
  let runs = 0;
  await assert.rejects(tick(settings, Date.now(), async () => runs++, () => {
    throw new Error('planner unavailable');
  }), /planner unavailable/);
  assert.equal(runs, 0);
  assert.equal(await f.step(1), 1);
});
