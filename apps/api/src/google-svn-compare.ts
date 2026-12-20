import { createHash } from 'node:crypto';
import {
  maxFileBytes,
  maxBatchBytes,
  type SourceItem,
} from './svn-pull-source.js';
import { HttpError } from './drive-db.js';

export type DriveItem = {
  id: string;
  path: string;
  folder: boolean;
  size: number | null;
  hash?: string;
  reason?: string;
  version?: string;
  mimeType?: string;
};
export type Baseline = {
  path: string;
  id: string;
  folder: boolean;
  hash: string | null;
  etag: string;
};
// A hash is a read optimization, never a new common ancestor.
export type SvnHashes = ReadonlyMap<string, string>;
const versionKey = (r: SourceItem) =>
  createHash('sha256')
    .update(JSON.stringify([r.path, r.size, r.etag]))
    .digest('hex');
export type Status = 'receive' | 'send' | 'check' | 'same';
export type Row = {
  path: string;
  folder: boolean;
  status: Status;
  reason: string;
  driveSize: number | null;
  svnSize: number | null;
  driveId?: string;
  duplicate?: boolean;
  pairedPath?: string;
  recommendation?: {
    title: string;
    reason: string;
    action?: 'drivePath' | 'svnPath' | 'copy' | 'stage';
  };
};
function index<T extends { path: string }>(entries: T[]) {
  const result = new Map<string, T[]>();
  for (const entry of entries) {
    const key = entry.path.normalize('NFC');
    const bucket = result.get(key) ?? [];
    bucket.push(entry);
    result.set(key, bucket);
  }
  return result;
}

// Only verified matches advance the common ancestor. No inference of deletion
// from absence: either service can silently hide files after a permission change.
export async function compareGoogleSvn(
  files: DriveItem[],
  remote: SourceItem[],
  baseline: Baseline[],
  read: (file: SourceItem) => Promise<Buffer>,
  cached?: SvnHashes,
) {
  const hashes = new Map<string, string>();
  function knownHash(r: SourceItem, old?: Baseline) {
    if (!r.etag || /^W\//i.test(r.etag)) return null;
    const key = versionKey(r);
    const hash = cached?.get(key) ?? (old?.etag === r.etag ? old.hash : null);
    if (hash) hashes.set(key, hash);
    return hash;
  }
  async function digest(r: SourceItem) {
    const bytes = await read(r);
    if (bytes.length !== r.size) throw new HttpError(409, 'SVN 변경 감지');
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (r.etag && !/^W\//i.test(r.etag)) hashes.set(versionKey(r), hash);
    return hash;
  }
  const drive = index(files),
    svn = index(remote),
    prior = new Map(baseline.map((b) => [b.path, b]));
  const priorPaths = new Map(baseline.map((b) => [b.id, b.path]));
  const next = new Map(prior),
    rows: Row[] = [];
  const paths = new Set([...drive.keys(), ...svn.keys(), ...prior.keys()]);
  if (paths.size > 3000)
    throw new HttpError(
      413,
      '비교 이력이 너무 많습니다. 더 작은 하위 폴더를 선택하세요.',
    );
  let budget = maxBatchBytes;
  const blocked = new Set<string>();
  const oneSided = new Set<string>();
  for (const path of [...paths].sort()) {
    const left = drive.get(path) ?? [],
      right = svn.get(path) ?? [],
      g = left[0],
      r = right[0],
      old = prior.get(path);
    const folder = g?.folder ?? r?.folder ?? old!.folder;
    function emit(status: Status, reason: string) {
      if (
        status === 'check' &&
        (folder || r?.folder || left.some((i) => i.folder))
      )
        blocked.add(path);
      rows.push({
        path,
        folder,
        status,
        reason,
        driveSize: g?.size ?? null,
        svnSize: r && !r.folder ? r.size : null,
        driveId: left.length === 1 ? g.id : undefined,
        duplicate: left.length > 1 || right.length > 1,
      });
    }
    let parent = path;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (blocked.has(parent)) break;
    }
    if (blocked.has(parent)) {
      emit('check', '상위 폴더 확인 필요');
      continue;
    }
    if (left.length > 1 || right.length > 1) {
      emit('check', '동일 경로 중복');
      continue;
    }
    if (g?.reason) {
      emit('check', g.reason);
      continue;
    }
    if (!folder && Boolean(g) !== Boolean(r)) oneSided.add(path);
    if (g && priorPaths.has(g.id) && priorPaths.get(g.id) !== path) {
      emit('check', 'Google Drive 경로 변경 확인 필요');
      continue;
    }
    if (old && (!r || !g || g.id !== old.id || old.folder !== folder)) {
      emit('check', '이동·삭제 또는 접근 권한 확인 필요');
      continue;
    }
    if (!g) {
      emit('receive', 'SVN에만 있음');
      continue;
    }
    if (!r) {
      emit('send', 'Google Drive에만 있음');
      continue;
    }
    if (g.folder !== r.folder) {
      emit('check', '파일과 폴더가 겹침');
      continue;
    }
    let hash: string | null = null;
    if (!folder) {
      if (!g.hash || g.size === null) {
        emit('check', '내용 확인 불가');
        continue;
      }
      if (!old && g.size !== r.size) {
        emit('check', '내용 다름');
        continue;
      }
      hash = knownHash(r, old);
      if (!hash) {
        if (r.size > maxFileBytes || r.size > budget) {
          emit('check', '비교 용량 한도 초과');
          continue;
        }
        budget -= r.size;
        try {
          hash = await digest(r);
        } catch (e) {
          if (e instanceof HttpError && e.status === 422) {
            emit('check', 'SVN 읽기 권한 확인 필요');
            continue;
          }
          throw e;
        }
      }
      if (hash === g.hash && r.size !== g.size)
        throw new HttpError(
          409,
          '크기와 체크섬이 일치하지 않습니다. 다시 비교하세요.',
        );
      if (hash !== g.hash) {
        if (!old) emit('check', '내용 다름');
        else if (g.hash === old.hash) emit('receive', 'SVN 수정');
        else if (hash === old.hash) emit('send', 'Google Drive 수정');
        else emit('check', '양쪽 수정');
        continue;
      }
    }
    next.set(path, { id: g.id, path, folder, etag: r.etag, hash });
    emit('same', '동일');
  }
  // Only compare unmatched files, after spending the read budget on exact paths.
  // Keep both paths visible, and never infer which side should be changed.
  const local = new Map<string, Row[]>(),
    candidates = new Map<number, Row[]>();
  const unmatched = rows.filter((row) => oneSided.has(row.path));
  for (const row of unmatched) {
    const g = drive.get(row.path)?.[0];
    if (!g?.hash || g.reason || g.size === null || svn.has(row.path)) continue;
    const key = g.size + ':' + g.hash;
    const group = local.get(key) ?? [];
    group.push(row);
    local.set(key, group);
    if (!candidates.has(g.size)) candidates.set(g.size, []);
  }
  for (const row of unmatched) {
    if (!drive.has(row.path) && row.svnSize !== null)
      candidates.get(row.svnSize)?.push(row);
  }
  let readsLeft = 64;
  // Reserve the download budget deterministically before starting requests.
  // Store digests only, and cap concurrent bodies on the small API worker.
  const pending: SourceItem[] = [];
  const moveHashes = new Map<SourceItem, string>();
  for (const [size, group] of candidates) {
    for (const row of group) {
      const item = svn.get(row.path)![0];
      const known = knownHash(item, prior.get(row.path));
      if (known) moveHashes.set(item, known);
      else if (size <= maxFileBytes && size <= budget && readsLeft) {
        budget -= size;
        readsLeft--;
        pending.push(item);
      }
    }
  }
  for (let i = 0; i < pending.length; i += 3) {
    await Promise.all(
      pending.slice(i, i + 3).map(async (item) => {
        try {
          moveHashes.set(item, await digest(item));
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 422))
            throw error;
        }
      }),
    );
  }
  for (const [size, group] of candidates) {
    if (!group.length) continue;
    const matches = new Map<string, Row[]>();
    let complete = true;
    for (const row of group) {
      const hash = moveHashes.get(svn.get(row.path)![0]);
      if (!hash) {
        complete = false;
        break;
      }
      const key = size + ':' + hash;
      const bucket = matches.get(key) ?? [];
      bucket.push(row);
      matches.set(key, bucket);
    }
    if (!complete) {
      for (const row of [
        ...group,
        ...unmatched.filter((r) => r.driveSize === size && !svn.has(r.path)),
      ]) {
        if (row.status !== 'check') {
          row.status = 'check';
          row.reason = '이동 비교 미완료 · 용량 또는 권한 확인';
        }
      }
      continue;
    }
    for (const [key, right] of matches) {
      const left = local.get(key);
      if (!left) continue;
      if (left.length !== 1 || right.length !== 1 || size === 0) {
        for (const row of [...left, ...right]) {
          row.status = 'check';
          row.reason = '동일 내용 중복 · 경로 확인 필요';
        }
        continue;
      }
      const [a] = left,
        [b] = right;
      const parent = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
      const renamed = a.path.split('/').at(-1) !== b.path.split('/').at(-1);
      const kind =
        parent(a.path) === parent(b.path)
          ? '이름 변경'
          : renamed
            ? '이동 및 이름 변경'
            : '이동';
      const previous = priorPaths.get(a.driveId!);
      const established = previous ? prior.get(previous) : undefined;
      const sameHistory = established?.hash === drive.get(a.path)?.[0].hash;
      const driveChanged =
        sameHistory && previous === b.path && !prior.has(a.path);
      const svnChanged =
        sameHistory && previous === a.path && !prior.has(b.path);
      const recommendation: NonNullable<Row['recommendation']> = driveChanged
        ? {
            title: 'Drive 경로 유지 · SVN 변경 후보에 추가',
            action: 'drivePath',
            reason:
              '마지막 일치 이후 같은 Drive 파일의 경로가 바뀌었습니다. 내용은 같으므로 SVN 경로 변경만 커밋 후보에 담으세요.',
          }
        : {
            title: renamed
              ? parent(a.path) === parent(b.path)
                ? 'Drive 파일명을 SVN과 맞추기'
                : 'Drive 위치와 파일명을 SVN과 맞추기'
              : 'Drive 파일을 SVN 폴더로 이동',
            action: 'svnPath',
            reason: svnChanged
              ? 'Drive 경로는 마지막 일치 때와 같고 SVN 경로만 달라졌습니다. 내용이 같아 다시 받을 필요가 없습니다.'
              : '내용은 같지만 어느 쪽에서 옮겼는지 확인되지 않습니다. SVN 구조를 유지하려면 Drive 경로만 맞추세요.',
          };
      for (const [row, peer] of [
        [a, b],
        [b, a],
      ]) {
        row.status = 'check';
        row.reason = '동일 내용 · ' + kind + ' 후보';
        row.pairedPath = peer.path;
        row.recommendation = recommendation;
      }
    }
  }
  for (const row of rows) {
    if (row.status !== 'check' || row.recommendation) continue;
    const hold = (title: string, reason: string) => ({ title, reason });
    const message = row.reason;
    if (message === '양쪽 수정' || message === '내용 다름') {
      row.recommendation =
        row.svnSize !== null && row.svnSize <= maxFileBytes
          ? {
              title: 'SVN 파일을 새 파일로 가져오기',
              action: 'copy',
              reason:
                (message === '양쪽 수정'
                  ? '양쪽에서 모두 수정했습니다. '
                  : '같은 경로에 내용이 다른 파일이 있습니다. ') +
                '기존 Drive 파일은 보존하고 새 파일로 연결을 전환한 뒤 두 버전을 대조하세요.',
            }
          : hold(
              '두 버전 직접 대조',
              '가져오기 용량 한도를 넘었습니다. 원본을 덮어쓰지 말고 비교하세요.',
            );
    } else if (message === 'Google 문서 변환 미지원') {
      const ext: Record<string, string> = {
        'application/vnd.google-apps.document': 'DOCX',
        'application/vnd.google-apps.spreadsheet': 'XLSX',
        'application/vnd.google-apps.presentation': 'PPTX',
      };
      const format = ext[drive.get(row.path)?.[0].mimeType ?? ''];
      const newPath =
        format && !row.path.toLowerCase().endsWith('.' + format.toLowerCase())
          ? row.path + '.' + format.toLowerCase()
          : row.path;
      row.recommendation =
        format && !svn.has(newPath) && !svn.has(row.path)
          ? {
              title: format + ' 커밋 후보에 추가',
              action: 'stage',
              reason:
                'Google 원본은 유지됩니다. 후보 등록 후 실제 커밋 전에 Office 형식의 내용과 서식을 확인하세요.',
            }
          : hold(
              '변환본을 먼저 확인',
              'Google 원본은 직접 비교할 수 없습니다. 내보낸 파일과 SVN 파일을 대조하세요.',
            );
    } else if (row.duplicate || message.includes('중복')) {
      row.recommendation = hold(
        '연결할 파일을 먼저 구분',
        '후보가 여러 개이므로 각 파일의 위치와 내용을 확인하고 중복 이름을 정리하세요.',
      );
    } else if (message.includes('이동·삭제') || message.includes('경로 변경')) {
      row.recommendation = hold(
        '원래 위치와 접근 권한 확인',
        '이동하거나 접근 권한이 바뀌었을 수 있습니다. 삭제나 복원 전에 양쪽 경로를 확인하세요.',
      );
    } else if (message.includes('상위 폴더') || message.includes('겹침')) {
      row.recommendation = hold(
        '상위 경로 정리 후 다시 비교',
        '파일과 폴더의 이름이 겹치지 않도록 상위 폴더부터 확인하세요.',
      );
    } else if (message.includes('바로가기')) {
      row.recommendation = hold(
        '바로가기 대신 원본 사용',
        '바로가기는 동기화할 수 없습니다. 원본을 연결 범위에 두거나 바로가기를 제외하세요.',
      );
    } else if (message.includes('용량')) {
      row.recommendation = hold(
        '파일 크기와 권한 확인',
        '파일별 비교 한도와 읽기 권한을 확인한 뒤 다시 비교하세요.',
      );
    } else {
      row.recommendation = hold(
        '보류 후 원본 확인',
        '양쪽에서 원본을 열 수 있는지, 경로와 읽기 권한이 올바른지 확인하세요.',
      );
    }
  }
  return { rows, baseline: [...next.values()], hashes };
}
