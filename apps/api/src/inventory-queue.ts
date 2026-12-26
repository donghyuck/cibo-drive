// Scans append newly discovered folders to the same queue. Refill slots after
// each completion, including after the initial root expands into many siblings.
export async function scanInventory<T>(
  queue: T[],
  limit: number,
  visit: (entry: T) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid scan limit');
  let next = 0;
  let active = 0;
  let stopped = false;
  return new Promise<void>((resolve, reject) => {
    function pump() {
      if (stopped) return;
      while (active < limit && next < queue.length) {
        const entry = queue[next++];
        active++;
        Promise.resolve().then(() => visit(entry)).then(() => {
          active--;
          pump();
        }, error => {
          stopped = true;
          reject(error);
        });
      }
      if (!active) resolve();
    }
    pump();
  });
}
