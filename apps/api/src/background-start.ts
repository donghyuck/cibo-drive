import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// The release tool installs this marker in the stopped container, before
// Node starts. A process restart during staging must not release the gate.
export const holdPath = '/app/.cibo-background-hold';

export async function startWhenActive(
  start: () => void,
  path = holdPath,
  interval = 1000,
) {
  let waiting = false;
  for (;;) {
    try {
      await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      if (!waiting) console.warn('Background activation marker unreadable');
    }
    if (!waiting) console.log('Background tasks waiting for API activation');
    waiting = true;
    await sleep(interval, undefined, { ref: false });
  }
  start();
  if (waiting) console.log('Background tasks activated');
}
