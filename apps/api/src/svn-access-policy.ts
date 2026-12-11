import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { HttpError } from './drive-db.js';
import { svnAddress } from './svn-history.js';

type Policy = { allowedPaths: string[]; revision: number };
const input = z.object({
  allowedPaths: z.array(z.string().trim().min(1).max(1024)).max(8),
  revision: z.number().int().min(0).max(2147483646),
}).strict();

export function svnAccessPolicy(db: pg.Pool, env: NodeJS.ProcessEnv) {
  const environmentPaths = (env.CIBO_SVN_ALLOWED_ROOTS ?? '').split(',').flatMap((path) => {
    try { return [svnAddress(path.trim()).href]; }
    catch { return []; }
  });
  const keyConfigured = /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  async function current(): Promise<Policy> {
    const { rows: [saved] } = await db.query<Policy>(
      'SELECT allowed_paths AS "allowedPaths", revision FROM svn_access_policy WHERE singleton',
    );
    return saved ?? { allowedPaths: [...new Set(environmentPaths)], revision: 0 };
  }
  const admin = Router();
  admin.get('/', async (_req, res) => {
    res.json({ ...(await current()), keyConfigured });
  });
  admin.put('/', async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'HTTPS SVN 허용 경로는 최대 8개까지 등록할 수 있습니다.');
    const { revision } = parsed.data;
    const paths = parsed.data.allowedPaths.map((value, index) => {
      try {
        const url = svnAddress(value);
        const path = url.pathname.replace(/\/+$/, '');
        if (!path) throw new Error('Missing path');
        return url.origin + path;
      } catch {
        throw new HttpError(400, `경로 ${index + 1}에 저장소 경로를 포함한 HTTPS 주소를 입력하세요.`);
      }
    });
    const allowedPaths = [...new Set(paths)];
    const { rows: [saved] } = revision === 0
      ? await db.query<Policy>(
          'INSERT INTO svn_access_policy(singleton, allowed_paths, revision) VALUES(true, $1, 1) ' +
          'ON CONFLICT DO NOTHING RETURNING allowed_paths AS "allowedPaths", revision',
          [allowedPaths],
        )
      : await db.query<Policy>(
          'UPDATE svn_access_policy SET allowed_paths=$1, revision=revision+1 WHERE singleton AND revision=$2 ' +
          'RETURNING allowed_paths AS "allowedPaths", revision',
          [allowedPaths, revision],
        );
    if (!saved) throw new HttpError(409, '다른 관리자가 설정을 변경했습니다. 최신 설정을 불러와 다시 저장하세요.');
    res.json({ ...saved, keyConfigured });
  });
  return { admin, current, keyConfigured };
}
