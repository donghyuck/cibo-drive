import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';
import { HttpError, nameOf } from './drive-db.js';
import { sha256 } from './drive-create.js';
import { directoryUrl } from './svn-directories.js';
import {
  svnPullSource,
  hiddenPath,
  type SourceItem,
  maxFileBytes,
} from './svn-pull-source.js';

export type Local = {
  id: string;
  path: string;
  hash: string | null;
  folder: boolean;
  revision: number;
  author?: string;
  protected?: boolean;
};
export type Baseline = Pick<Local, 'id' | 'path' | 'hash' | 'folder'> & {
  etag: string;
};
export type Change = Local & {
  action: 'add' | 'modify' | 'rename' | 'move' | 'delete';
  from?: string;
  reason?: string;
  group: string;
  put: boolean;
  etag?: string;
};
const parent = (path: string) =>
  path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const under = (path: string, root: string) =>
  path === root || path.startsWith(root + '/');
const validPath = (path: string) =>
  path.split('/').every((s) => {
    try {
      return s.length > 0 && nameOf(s) === s && !/[%@]/.test(s);
    } catch {
      return false;
    }
  });
export function planCommit(
  base: Baseline[],
  local: Local[],
  remote: SourceItem[],
  deleted: Set<string>,
) {
  const byId = new Map(base.map((b) => [b.id, b]));
  const now = new Map(local.map((l) => [l.id, l]));
  const src = new Map(remote.map((r) => [r.path, r]));
  const changes: Change[] = [];
  for (const current of [
    ...local,
    ...base
      .filter((b) => !now.has(b.id))
      .map((b) => ({ ...b, revision: -1 }) as Local),
  ]) {
    const b = byId.get(current.id),
      l = now.get(current.id);
    const action = !l
      ? 'delete'
      : !b
        ? 'add'
        : b.path !== l.path
          ? parent(b.path) === parent(l.path)
            ? 'rename'
            : 'move'
          : 'modify';
    const from = b?.path;
    const existing = from ? src.get(from) : undefined;
    const put = !!l && !l.folder && (!b || b.hash !== l.hash);
    if (action === 'modify' && !put && !current.protected) continue;
    let reason: string | undefined;
    if (
      current.protected ||
      hiddenPath(current.path) ||
      (from && hiddenPath(from))
    )
      reason = '숨김 항목 또는 별도 연결';
    else if (!l && !deleted.has(current.id))
      reason = '원본 삭제 여부 확인 필요';
    else if (
      b &&
      (!existing || existing.folder !== b.folder || existing.etag !== b.etag)
    )
      reason = 'SVN 변경 충돌';
    else if ((!b || b.path !== current.path) && src.has(current.path))
      reason = '대상 경로 충돌';
    else if (put && !l?.hash) reason = '체크섬 확인 필요';
    else if (!validPath(current.path) || (from && !validPath(from)))
      reason = '지원하지 않는 경로';
    changes.push({
      ...current,
      action,
      from,
      put,
      reason,
      group: current.id,
      etag: b?.etag,
    });
  }
  // A changed folder and its descendants form one indivisible approval.
  const dirs = changes
    .filter((c) => c.folder)
    .sort((a, b) => a.path.length - b.path.length);
  for (const dir of dirs) {
    const children = changes.filter(
      (c) =>
        under(c.path, dir.path) ||
        !!(dir.from && c.from && under(c.from, dir.from)),
    );
    for (const c of children) c.group = dir.group;
    if (dir.from) {
      const previous = new Map(base.map((b) => [b.path, b]));
      if (
        remote.some(
          (r) =>
            under(r.path, dir.from!) &&
            (!previous.has(r.path) || previous.get(r.path)?.etag !== r.etag),
        )
      )
        dir.reason = '하위 SVN 변경 확인 필요';
      for (const b of base.filter((b) => under(b.path, dir.from!))) {
        const dest = now.get(b.id);
        if (
          dir.action === 'delete'
            ? !!dest
            : !dest || dest.path !== dir.path + b.path.slice(dir.from.length)
        )
          dir.reason = '하위 경로 변경 확인 필요';
      }
    }
  }
  const unsafe = new Set(changes.filter((c) => c.reason).map((c) => c.group));
  for (const c of changes)
    if (unsafe.has(c.group)) c.reason ??= '상위 또는 하위 항목 보류';
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

type Credential = {
  address: string;
  directory: string;
  username: string;
  password: string;
};
export type Remote = {
  info?(): Promise<{ uuid: string; revision: number }>;
  snapshot(
    paths?: string[],
  ): Promise<{ uuid: string; revision: number; items: SourceItem[] }>;
  submit(
    id: string,
    revision: number,
    message: string,
    changes: Change[],
    files: Map<string, Buffer>,
  ): Promise<void>;
  receipt(id: string, from: number): Promise<number | undefined>;
  verify(changes: Change[], revision: number): Promise<void>;
};

function logReceipt(data: Buffer, id: string, author: string) {
  let rev = 0,
    authorName = '',
    operation = '',
    prop = false,
    reading = false,
    found: number | undefined;
  const parser = new SaxesParser();
  parser.on('doctype', () => {
    throw Error();
  });
  parser.on('opentag', (node) => {
    if (node.name === 'logentry') {
      rev = Number(node.attributes.revision);
      authorName = '';
      operation = '';
    }
    if (node.name === 'author') reading = true;
    if (
      node.name === 'property' &&
      node.attributes.name === 'cibo:operation-id'
    )
      prop = true;
  });
  parser.on('text', (s) => {
    if (reading) authorName += s;
    if (prop) operation += s;
  });
  parser.on('closetag', (node) => {
    if (node.name === 'author') reading = false;
    if (node.name === 'property') prop = false;
    if (node.name === 'logentry' && operation === id && authorName === author) {
      if (found) throw Error('duplicate SVN operation');
      found = rev;
    }
  });
  parser.write(data.toString()).close();
  return found;
}

// Only trusted server configuration can enable an outbound commit origin.
export function svnRemote(
  credential: Credential,
  allowed: string[],
  test?: { root: string; list: () => Promise<SourceItem[]> },
): Remote {
  const { address, directory, username, password } = credential;
  const target = directoryUrl(address, directory);
  if (!test && !allowed.includes(target.origin))
    throw new HttpError(403, '이 SVN 서버의 커밋은 활성화되지 않았습니다.');
  const root = (test?.root ?? target.href).replace(/\/$/, '');
  if (test && !/^svn:\/\/127\.0\.0\.1:\d+\//.test(root))
    throw Error('fixture only');
  if (!username || /[\r\n]/.test(password + username))
    throw new HttpError(403, '개인 SVN 계정을 확인하세요.');
  const path = (p: string) => {
    if (!validPath(p)) throw new HttpError(400, '지원하지 않는 경로입니다.');
    return root + '/' + p.split('/').map(encodeURIComponent).join('/');
  };
  async function run(
    program: string,
    args: string[],
    files?: Map<string, Buffer>,
  ) {
    const temp = await mkdtemp(join(tmpdir(), 'cibo-svn-'));
    try {
      if (files)
        for (const [name, bytes] of files)
          await writeFile(join(temp, name), bytes, { mode: 0o600 });
      return await new Promise<Buffer>((resolve, reject) => {
        const proc = spawn(
          program,
          [
            '--config-dir',
            temp,
            '--non-interactive',
            '--no-auth-cache',
            '--username',
            username,
            '--password-from-stdin',
            ...args,
          ],
          {
            cwd: temp,
            timeout: 90000,
            killSignal: 'SIGKILL',
            env: {
              PATH: process.env.PATH,
              HOME: temp,
              LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
            },
            stdio: ['pipe', 'pipe', 'ignore'],
          },
        );
        const chunks: Buffer[] = [];
        let size = 0;
        proc.stdout.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxFileBytes) proc.kill('SIGKILL');
          else chunks.push(chunk);
        });
        proc.stdin.on('error', () => {});
        proc.stdin.end(password + '\n');
        const fail = () =>
          reject(
            new HttpError(
              502,
              'SVN 처리 결과를 확인할 수 없습니다. 계정과 경로 권한을 확인하세요.',
            ),
          );
        proc.on('error', fail);
        proc.on('close', (code) =>
          code === 0 ? resolve(Buffer.concat(chunks)) : fail(),
        );
      });
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  }
  async function info() {
    const parser = new SaxesParser();
    let uuid = '',
      revision = NaN,
      inside = false;
    parser.on('doctype', () => {
      throw Error('Invalid SVN metadata');
    });
    parser.on('opentag', (node) => {
      if (node.name === 'entry') revision = Number(node.attributes.revision);
      inside = node.name === 'uuid';
    });
    parser.on('text', (s) => {
      if (inside) uuid += s;
    });
    parser.on('closetag', () => {
      inside = false;
    });
    parser
      .write((await run('svn', ['info', '--xml', root])).toString())
      .close();
    if (!uuid || !Number.isSafeInteger(revision))
      throw new HttpError(409, 'SVN 버전을 확인할 수 없습니다.');
    return { uuid, revision };
  }
  return {
    info,
    async snapshot(paths) {
      const { uuid, revision } = await info();
      const included = paths
        ? new Set(
            paths.flatMap((p) => {
              const parts = p.split('/');
              return parts.map((_, i) =>
                parts
                  .slice(0, i + 1)
                  .join('/')
                  .normalize('NFC'),
              );
            }),
          )
        : undefined;
      const items = await (test
        ? test.list()
        : svnPullSource(address, directory, username, password).list(
            true,
            true,
            true,
            {
              concurrency: 2,
              ignore: included
                ? (p) => !included.has(p.normalize('NFC'))
                : undefined,
            },
          ));
      const after = await info();
      if (after.revision !== revision || after.uuid !== uuid)
        throw new HttpError(409, 'SVN 변경 중입니다. 다시 검토하세요.');
      return { uuid, revision, items };
    },
    async submit(id, revision, message, changes, files) {
      const args = [
        '-r',
        String(revision),
        '-m',
        message,
        '--with-revprop',
        'cibo:operation-id=' + id,
      ];
      for (const c of [...changes].sort(
        (a, b) => a.path.length - b.path.length,
      )) {
        if (c.action === 'add' && c.folder) args.push('mkdir', path(c.path));
        if (c.group === c.id && c.action === 'delete')
          args.push('rm', path(c.path));
        if (c.group === c.id && (c.action === 'rename' || c.action === 'move'))
          args.push('mv', path(c.from!), path(c.path));
        if (c.put) args.push('put', c.id, path(c.path));
      }
      await run('svnmucc', args, files);
    },
    async receipt(id, from) {
      return logReceipt(
        await run('svn', [
          'log',
          '--xml',
          '--with-all-revprops',
          '-r',
          String(from) + ':HEAD',
          root,
        ]),
        id,
        username,
      );
    },
    async verify(changes, revision) {
      for (const c of changes)
        if (c.action !== 'delete' && !c.folder) {
          const bytes = await run('svn', [
            'cat',
            '-r',
            String(revision),
            path(c.path) + '@' + revision,
          ]);
          if (sha256(bytes) !== c.hash)
            throw new HttpError(409, 'SVN 저장본 체크섬이 다릅니다.');
        }
    },
  };
}
