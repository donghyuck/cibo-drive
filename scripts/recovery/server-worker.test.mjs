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
