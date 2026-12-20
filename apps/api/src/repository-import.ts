import express from 'express';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { gitlab } from './gitlab.js';
import { personalSvnCredentials } from './personal-svn.js';
import { matchesListedEtag, svnPullSource } from './svn-pull-source.js';
import { directoryUrl } from './svn-directories.js';
import { HttpError, nameOf } from './drive-db.js';
import { folder } from './drive-reads.js';
import { importOriginal } from './repository-stream.js';
import { requestSvnHistory } from './svn-transport.js';

const source = z.object({ provider: z.enum(['svn', 'gitlab']), id: z.uuid() });
const browse = source
  .extend({
    directory: z.string().max(2048),
    page: z.number().int().min(1).max(10000),
  })
  .strict();
const selection = source
  .extend({
    parent: z.uuid(),
    path: z.string().min(1).max(2048),
    version: z.string().min(1).max(2048),
    size: z.number().int().nonnegative().nullable(),
  })
  .strict();
let pending = 0;

export function repositoryImport(settings: Settings) {
  const router = express.Router(),
    git = gitlab(settings);
  const { db } = settings;
  router.use((_req, res, next) => {
    if (!['editor', 'admin'].includes(res.locals.user.role))
      throw new HttpError(403, '팀 폴더 편집 권한이 필요합니다.');
    next();
  });
  async function svn<T>(
    account: string,
    id: string,
    directory: string,
    work: (repo: ReturnType<typeof svnPullSource>) => Promise<T>,
  ) {
    const { row, password } = await personalSvnCredentials(
      settings,
      id,
      account,
    );
    directoryUrl(row.address, directory);
    const repo = (settings.personalSvnSource ?? svnPullSource)(
      row.address,
      directory,
      row.username,
      password,
    );
    const result = await work(repo);
    if (
      !(
        await db.query(
          'SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2 AND sealed_password=$3 AND address=$4 AND username=$5',
          [id, account, row.sealed_password, row.address, row.username],
        )
      ).rowCount
    )
      throw new HttpError(409, '저장소 연결이 변경되었습니다.');
    return result;
  }
  router.post('/list', async (req, res) => {
    const input = browse.safeParse(req.body);
    if (!input.success) throw new HttpError(400, '저장소 경로를 확인하세요.');
    const { provider, id, directory, page } = input.data;
    const user = res.locals.user;
    if (provider === 'gitlab') {
      const result = await git.read(user, {
        bindingId: id,
        kind: 'tree',
        path: directory || undefined,
        page,
      });
      const items = result.items.flatMap((row: Record<string, unknown>) => {
        if (!['tree', 'blob'].includes(String(row.type))) return [];
        return [
          {
            path: row.path,
            folder: row.type === 'tree',
            version: row.id,
            size: null,
          },
        ];
      });
      res.json({ items, nextPage: result.nextPage });
    } else {
      const entries = await svn(user.id, id, directory, (repo) =>
        repo.list(true, true, false, { shallow: true }),
      );
      res.json({
        items: entries.map((e) => ({
          path: directory ? directory + '/' + e.path : e.path,
          folder: e.folder,
          version: e.etag,
          size: e.size,
        })),
      });
    }
  });
  // One source file per request keeps peak memory bounded, even for a long selection.
  router.post('/file', async (req, res) => {
    const input = selection.safeParse(req.body);
    if (!input.success)
      throw new HttpError(400, '가져올 파일을 다시 선택하세요.');
    const { provider, id, path, version, size, parent } = input.data;
    const user = res.locals.user;
    const name = nameOf(path.split('/').at(-1));
    await folder(db, parent, user.space_id);
    if (pending >= 2)
      throw new HttpError(
        429,
        '다른 파일을 가져오는 중입니다. 잠시 후 다시 시도하세요.',
      );
    pending++;
    try {
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(3600000),
      ]);
      if (
        provider === 'gitlab' &&
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(version)
      )
        throw new HttpError(400, 'GitLab 파일 버전을 확인하세요.');
      if (provider === 'svn' && size === null)
        throw new HttpError(400, 'SVN 파일을 다시 선택하세요.');
      const saved = await importOriginal(
        settings,
        user,
        parent,
        name,
        provider === 'gitlab' ? { blob: version } : { size: size! },
        async () => {
          if (provider === 'gitlab') return git.original(user, id, path);
          const { row, password } = await personalSvnCredentials(
            settings,
            id,
            user.id,
          );
          const url = directoryUrl(row.address, path);
          url.pathname = url.pathname.slice(0, -1);
          const headers: Record<string, string> = row.username
            ? {
                Authorization:
                  'Basic ' +
                  Buffer.from(row.username + ':' + password).toString('base64'),
              }
            : {};
          const response = settings.personalSvnSource
            ? new Response(
                new Uint8Array(
                  await settings
                    .personalSvnSource(row.address, '', row.username, password)
                    .read({ path, folder: false, size: size!, etag: version }),
                ),
                { headers: { etag: version } },
              )
            : await requestSvnHistory(url, {
                method: 'GET',
                headers,
                body: '',
                signal,
              });
          if (
            response.status !== 200 ||
            !matchesListedEtag(response.headers.get('etag'), version)
          ) {
            await response.body?.cancel();
            throw new HttpError(
              409,
              'SVN 파일이 변경되었거나 읽을 수 없습니다. 다시 선택하세요.',
            );
          }
          return {
            response,
            recheck: async () => {
              const { row: current } = await personalSvnCredentials(
                settings,
                id,
                user.id,
              );
              if (current.sealed_password !== row.sealed_password)
                throw new HttpError(409, 'SVN 연결이 변경되었습니다.');
            },
          };
        },
        signal,
      );
      res.status(201).json(saved);
    } finally {
      pending--;
    }
  });
  return router;
}
