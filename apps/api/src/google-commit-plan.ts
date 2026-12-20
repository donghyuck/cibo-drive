import {
  planCommit,
  type Local,
  type Change,
  type Baseline,
} from './svn-commit.js';
import { maxFileBytes, type SourceItem } from './svn-pull-source.js';
import { mappedFiles, office, type SyncState } from './google-selection.js';
import { ignoreMatcher } from './google-ignore.js';
import type { DriveItem } from './google-svn-compare.js';
import { sha } from './google-sync-store.js';

export type Entry = Change & {
  driveId: string;
  version?: string;
  physical?: string;
  mime?: string;
  size?: number;
};
const key = (id: string) => sha(Buffer.from(id));
const parent = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const norm = (p: string) => p.normalize('NFC');

export async function commitPlan(
  files: DriveItem[],
  remote: SourceItem[],
  baseline: Baseline[],
  state: SyncState,
  root: string,
  trashed: (id: string, parent: string, name: string) => Promise<boolean>,
) {
  const ignore = ignoreMatcher(state.ignore ?? []);
  const mapped = mappedFiles(files, state).map((f) => ({
    ...f,
    path: norm(f.path),
  }));
  const current = new Map(mapped.map((f) => [f.id, f]));
  const staged = new Map((state.staged ?? []).map((c) => [c.id, c]));
  const base: Baseline[] = [],
    local: Local[] = [],
    deleted = new Set<string>(),
    ids = new Map<string, string>();
  const errors = new Map<string, string>();
  const unique = (path: string) =>
    mapped.filter((f) => f.path === path).length === 1;
  const known = new Map(baseline.map((b) => [b.id, b]));
  const all = new Set([...staged.keys(), ...known.keys()]);
  // Check parent trash evidence before accepting a descendant deletion.
  for (const id of [...all].sort(
    (a, b) =>
      (known.get(a)?.path.length ?? 0) - (known.get(b)?.path.length ?? 0),
  )) {
    const s = staged.get(id),
      old = known.get(id),
      g = current.get(id),
      k = key(id);
    const path = s?.target ?? g?.path ?? old!.path;
    const from = s
      ? (s.from ?? (s.etag !== undefined ? s.target : undefined))
      : old?.path;
    if (!s && g && path === old?.path) continue;
    if (
      !s &&
      old &&
      current.has(id) &&
      mapped.some((f) => f.id !== id && f.path === old.path)
    )
      errors.set(k, '기존 경로에 다른 항목이 있습니다');
    if (!g && (!old || !remote.some((r) => r.path === old.path))) continue;
    if (
      (s && [s.path, s.from, s.target].some((p) => p && ignore(p, s.folder))) ||
      ignore(path, s?.folder ?? old!.folder) ||
      (from && ignore(from, old?.folder ?? false))
    )
      continue;
    ids.set(k, id);
    if (from)
      base.push({
        id: k,
        path: from,
        folder: old?.folder ?? s!.folder,
        hash: s && s.etag !== old?.etag ? null : (old?.hash ?? null),
        etag: s?.etag ?? old?.etag ?? '',
      });
    if (!g) {
      if (s || !old) continue;
      const dir = parent(old.path),
        pid = dir ? baseline.find((b) => b.folder && b.path === dir)?.id : root;
      if (
        pid &&
        (!dir ||
          (current.get(pid)?.path === dir &&
            !current.get(pid)?.reason &&
            unique(dir)) ||
          deleted.has(key(pid))) &&
        !mapped.some((f) => f.path === old.path) &&
        !state.aliases?.some((a) => a.id === id) &&
        !state.exports?.some((a) => a.id === id)
      ) {
        try {
          if (await trashed(id, pid, old.path.split('/').at(-1)!))
            deleted.add(k);
        } catch {
          /* Absence or denied access is never proof of deletion. */
        }
      }
      continue;
    }
    const native = office[g.mimeType ?? ''];
    if (
      !g.version ||
      (s &&
        (s.path !== g.path ||
          s.version !== g.version ||
          s.folder !== g.folder)) ||
      (g.reason && !(native && g.reason === 'Google 문서 변환 미지원')) ||
      !unique(g.path) ||
      mapped.some((f) => f.id !== id && f.path === path) ||
      (native && !path.toLowerCase().endsWith(native[0])) ||
      ignore(norm(files.find((f) => f.id === id)!.path), g.folder) ||
      (g.size ?? 0) > maxFileBytes ||
      (old && old.folder !== g.folder) ||
      (from && old && old.path !== from) ||
      (old && !from && old.path !== path)
    )
      errors.set(k, '원본·경로 또는 크기 재검토 필요');
    local.push({
      id: k,
      path,
      folder: g.folder,
      revision: 0,
      hash: g.folder
        ? null
        : (g.hash ?? (native ? 'export:' + g.version : null)),
    });
  }
  const changes = planCommit(base, local, remote, deleted);
  const entries: Entry[] = changes.map((c) => {
    const driveId = ids.get(c.id)!,
      g = current.get(driveId),
      physical = files.find((f) => f.id === driveId)?.path;
    const entry = {
      ...c,
      driveId,
      version: g?.version,
      physical: physical && norm(physical),
      mime: office[g?.mimeType ?? '']?.[1],
      reason: c.reason ?? errors.get(c.id),
    };
    if (remote.some((r) => r.path !== c.path && norm(r.path) === norm(c.path)))
      entry.reason = '대상 경로 중복';
    if (c.from && !c.folder && (!c.etag || /^W\//i.test(c.etag)))
      entry.reason = 'SVN 버전 확인 필요';
    if (
      changes.some(
        (x) =>
          x.id !== c.id &&
          (x.path === c.path || (!!c.from && x.from === c.from)),
      )
    )
      entry.reason = '중복 경로';
    if (c.action !== 'delete') {
      let dir = parent(c.path);
      while (dir) {
        if (
          !unique(dir) ||
          !mapped.some((f) => f.path === dir && f.folder && !f.reason) ||
          (!remote.some((r) => r.folder && r.path === dir) &&
            !changes.some(
              (x) => x.folder && x.path === dir && x.group === c.group,
            ))
        )
          entry.reason = '상위 폴더를 먼저 확인하세요';
        dir = parent(dir);
      }
    }
    if (
      c.folder &&
      c.action === 'add' &&
      mapped.some(
        (f) =>
          f.path.startsWith(c.path + '/') &&
          f.reason &&
          !office[f.mimeType ?? ''] &&
          !ignore(f.path, f.folder),
      )
    )
      entry.reason = '하위 항목 접근 권한 확인 필요';
    if (
      c.group !== c.id &&
      changes.find((x) => x.id === c.group)?.action === 'add' &&
      c.action !== 'add'
    )
      entry.reason = '대상 폴더를 먼저 커밋하세요';
    if (
      c.folder &&
      c.from &&
      c.action !== 'delete' &&
      mapped.some(
        (f) =>
          f.path.startsWith(c.path + '/') &&
          !changes.some((x) => x.id === key(f.id) && x.group === c.group),
      )
    )
      entry.reason = '하위 파일 변경 확인 필요';
    return entry;
  });
  const held = new Set(entries.filter((e) => e.reason).map((e) => e.group));
  for (const e of entries)
    if (held.has(e.group)) e.reason ??= '같은 폴더의 변경 보류';
  return entries;
}
