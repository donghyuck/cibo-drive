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
import { refreshArchives } from './archive-management.mjs';
import { command } from './state.mjs';

const defaultSettings = '/settings';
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
async function save(statusFile, state) {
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

function scheduledState(state) {
  if (state.scheduled || !state.slot) return state.scheduled;
  // Older workers stored only the latest run. A later manual failure can
  // obscure a completed slot, but lastSuccess survives that failure.
  const covered =
    state.trigger === 'manual' &&
    Date.parse(state.lastSuccess) >= Date.parse(state.slot);
  return {
    slot: state.slot,
    attempts: state.attempts ?? 1,
    startedAt: state.startedAt,
    outcome: covered ? 'success' : state.outcome,
  };
}

function runBackup(retentionDays) {
  return command('bash', [
    'scripts/recovery/run-scheduled-backup.sh',
    '-',
    '/archives',
    '/keys/recipients.txt',
    String(retentionDays),
  ]);
}

export async function tick(
  settings = defaultSettings,
  now = Date.now(),
  run = runBackup,
) {
  const statusFile = settings + '/status/latest.json';
  const requestFile = settings + '/requested';
  const policy = await read(settings + '/policy.json');
  const slot = dueSlot(policy, now);
  const state = (await read(statusFile)) ?? {};
  const scheduled = scheduledState(state);
  const manual = await optional(() => stat(requestFile));
  const sameSlot = Date.parse(scheduled?.slot) === Date.parse(slot);
  const due =
    slot &&
    (!sameSlot ||
      (scheduled.outcome !== 'success' &&
        scheduled.attempts < 3 &&
        now - Date.parse(scheduled.startedAt) >= 15 * 60000));
  if (!manual && !due) return;
  const next = {
    lastSuccess: state.lastSuccess,
    scheduled,
    startedAt: new Date(now).toISOString(),
    finishedAt: null,
    outcome: 'running',
    trigger: due ? 'scheduled' : 'manual',
  };
  if (due)
    next.scheduled = {
      slot,
      attempts: sameSlot ? scheduled.attempts + 1 : 1,
      startedAt: next.startedAt,
      outcome: 'running',
    };
  await save(statusFile, next);
  try {
    await run(policy?.retentionDays === undefined ? 14 : policy.retentionDays);
    next.outcome = 'success';
    next.lastSuccess = new Date().toISOString();
  } catch (error) {
    next.outcome = 'failed';
    console.error('Backup failed', error.message);
  }
  next.finishedAt = new Date().toISOString();
  if (due) next.scheduled.outcome = next.outcome;
  await save(statusFile, next);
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
    try {
      await refreshArchives(defaultSettings, '/archives');
    } catch (error) {
      console.error('Backup archive management:', error.message);
    }
    await delay(30000);
  }
}
