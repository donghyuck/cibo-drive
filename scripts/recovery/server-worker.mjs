// One process owns the archive volume lock (see backup.Dockerfile).
import {
  readFile,
  writeFile,
  rename,
  unlink,
  stat,
  readdir,
  rm,
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from './state.mjs';

const settings = '/settings';
const statusFile = settings + '/status/latest.json';
const requestFile = settings + '/requested';
async function optional(load) {
  try {
    return await load();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}
async function read(path) {
  return optional(async () => JSON.parse(await readFile(path, 'utf8')));
}
async function save(state) {
  await writeFile(statusFile + '.new', JSON.stringify(state), { mode: 0o644 });
  await rename(statusFile + '.new', statusFile);
}

export function dueSlot(policy, now) {
  if (!policy?.enabled) return null;
  const offset = 9 * 3600000;
  const day = 86400000;
  const local = new Date(now + offset);
  const [hour, minute] = policy.time.split(':').map(Number);
  local.setUTCHours(hour, minute, 0, 0);
  let slot = local.getTime() - offset;
  if (slot > now) slot -= day;
  if (policy.frequency === 'weekly') {
    const weekday = new Date(slot + offset).getUTCDay();
    slot -= ((weekday - policy.weekday + 7) % 7) * day;
  }
  return slot >= Date.parse(policy.changedAt)
    ? new Date(slot).toISOString()
    : null;
}

async function tick() {
  const now = Date.now();
  const slot = dueSlot(await read(settings + '/policy.json'), now);
  const state = (await read(statusFile)) ?? {};
  const manual = await optional(() => stat(requestFile));
  const attempts = state.slot === slot ? (state.attempts ?? 0) : 0;
  const due =
    slot &&
    (state.slot !== slot ||
      (state.outcome !== 'success' &&
        attempts < 3 &&
        now - Date.parse(state.startedAt) >= 15 * 60000));
  if (!manual && !due) return;
  const next = {
    ...state,
    startedAt: new Date(now).toISOString(),
    finishedAt: null,
    outcome: 'running',
    trigger: manual ? 'manual' : 'scheduled',
  };
  if (slot) Object.assign(next, { slot, attempts: attempts + 1 });
  await save(next);
  try {
    await command('bash', [
      'scripts/recovery/run-scheduled-backup.sh',
      '-',
      '/archives',
      '/keys/recipients.txt',
    ]);
    next.outcome = 'success';
    next.lastSuccess = new Date().toISOString();
  } catch (error) {
    next.outcome = 'failed';
    console.error('Backup failed', error.message);
  }
  next.finishedAt = new Date().toISOString();
  await save(next);
  if (manual) await optional(() => unlink(requestFile));
}

import { pathToFileURL } from 'node:url';
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // Interrupted snapshots belong to this dedicated volume; flock excludes a live writer.
  for (const name of await readdir('/archives')) {
    if (/^\.stage\.[a-zA-Z0-9]+$/.test(name) || name === '.backup-lock')
      await rm('/archives/' + name, { recursive: true, force: true });
  }
  for (;;) {
    try {
      await tick();
    } catch (error) {
      console.error('Backup scheduler:', error.message);
    }
    await delay(30000);
  }
}
