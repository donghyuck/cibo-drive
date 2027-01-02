export type Tab = 'receive' | 'send' | 'check';
export type Change = {
  id?: string;
  path: string;
  from?: string;
  folder: boolean;
  size: number;
  action: 'create' | 'update' | 'delete' | 'modify' | 'add' | 'move' | 'rename';
  choice?: string;
  afterChildren?: boolean;
  group?: string;
  reason?: string;
  revision?: number;
  author?: string;
  etag?: string;
  hash?: string;
};
export type Status = {
  revision: number | null;
  receive: Change[];
  fileUpdates?: (Change & {id:string;choice:string;conflict:boolean})[];
  send: Change[];
  checkedAt: string;
  canPush: boolean;
  canPull: boolean;
};
export type Counts = {
  receive: number;
  send: number;
  check: number;
  deleted: number;
  added: number;
};
export const directions = ['receive', 'send', 'check'] as const;
export function split(status?: Status) {
  const receive = status?.receive ?? [],
    send = status?.send ?? [];
  return {
    receive: receive.filter((c) => !c.reason),
    send: send.filter((c) => !c.reason),
    check: [...receive, ...send].filter((c) => c.reason),
  };
}
export function primary(lists: ReturnType<typeof split>): Tab {
  return lists.receive.length
    ? 'receive'
    : lists.send.length
      ? 'send'
      : lists.check.length
        ? 'check'
        : 'receive';
}
export function itemCounts(lists: ReturnType<typeof split>, prefix: string) {
  const badges = new Map<string, Counts>();
  for (const dir of directions)
    for (const c of lists[dir]) {
      const path = prefix
        ? c.path.startsWith(prefix + '/')
          ? c.path.slice(prefix.length + 1)
          : ''
        : c.path;
      if (!path) continue;
      const name = path.split('/')[0];
      const counter = badges.get(name) ?? {
        receive: 0,
        send: 0,
        check: 0,
        deleted: 0,
        added: 0,
      };
      counter[dir]++;
      if (c.action === 'delete' && dir !== 'check') counter.deleted++;
      if (c.action === 'create' || c.action === 'add') counter.added++;
      badges.set(name, counter);
    }
  return badges;
}
export function pickIncoming(
  rows: Change[],
  current: Set<string>,
  change: Change,
  checked: boolean,
) {
  const next = new Set(current);
  for (const c of rows) {
    if (
      checked &&
      (c === change ||
        (c.folder &&
          c.action === 'create' &&
          change.path.startsWith(c.path + '/')))
    )
      next.add(c.choice!);
    if (
      !checked &&
      (c === change || (change.folder && c.path.startsWith(change.path + '/')))
    )
      next.delete(c.choice!);
  }
  return next;
}

export function directRemote(items: Change[], prefix: string) {
  const start = prefix ? prefix + '/' : '';
  return items.filter(
    (c) =>
      c.action === 'create' &&
      !c.id &&
      c.path.startsWith(start) &&
      !c.path.slice(start.length).includes('/'),
  );
}

export function pullRange(items: Change[], path: string) {
  const inside = (c: Change) =>
    !path || c.path === path || c.path.startsWith(path + '/');
  const required = (c: Change) =>
    c.action === 'create' && c.folder && path.startsWith(c.path + '/');
  const entries = items.filter(
    (c) => (inside(c) || required(c)) && (!path || c.action !== 'delete'),
  );
  const pending = entries.filter((c) => c.reason && !c.afterChildren);
  const ready = entries
    .filter((c) => !c.reason || c.afterChildren)
    .sort((a, b) =>
      a.action === 'delete' && b.action === 'delete'
        ? b.path.split('/').length - a.path.split('/').length
        : Number(a.action === 'delete') - Number(b.action === 'delete'),
    );
  return { ready, pending, parents: ready.filter(required).length };
}
