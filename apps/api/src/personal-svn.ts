import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError } from './drive-db.js';
import { createSvnHistory, requireSvnPath, svnAddress } from './svn-history.js';
import type { svnAccessPolicy } from './svn-access-policy.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

const connectionInput = z.object({
  address: z.string().trim().min(1).max(2048),
  username: z.string().trim().max(254).regex(/^[^:\x00-\x1f\x7f]*$/),
  password: z.string().max(512).regex(/^[^\x00-\x1f\x7f]*$/),
}).strict().refine((value) => Boolean(value.username) === Boolean(value.password));

type Connection = { id: string; address: string; username: string; sealed_password: string };
const fields = 'id, address, username';
const context = (owner: string, row: Omit<Connection, 'sealed_password'>) =>
  JSON.stringify(['personal-svn', owner, row.id, row.address, row.username]);

function address(value: string) {
  try { return svnAddress(value); }
  catch { throw new HttpError(400, '계정 정보나 쿼리 문자열이 없는 HTTPS SVN 주소를 입력하세요.'); }
}

export function personalSvn(
  { db, serverEnv = process.env }: Settings,
  policy: ReturnType<typeof svnAccessPolicy>,
) {
  const loadRoots = async () => (await policy.current()).allowedPaths.map(svnAddress);
  const read = createSvnHistory(loadRoots);
  const router = express.Router();
  const owner = (res: express.Response): string => res.locals.user.id;
  router.use((_req, res, next) => {
    if (res.locals.user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    next();
  });
  function requireConfig() {
    if (!policy.keyConfigured) throw new HttpError(503, '서버의 SVN 암호화 키 설정이 필요합니다.');
  }
  function connection(value: unknown) {
    requireConfig();
    const input = connectionInput.safeParse(value);
    if (!input.success) throw new HttpError(400, 'SVN 주소, 계정과 비밀번호를 확인하세요.');
    return input.data;
  }
  function connectionId(value: unknown) {
    const id = z.uuid().safeParse(value);
    if (!id.success) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    return id.data;
  }
  router.get('/', async (_req, res) => {
    const { rows } = await db.query(
      'SELECT ' + fields + ' FROM personal_svn_connection WHERE account_id=$1 ORDER BY address, username',
      [owner(res)],
    );
    const allowed = (await policy.current()).allowedPaths.length > 0;
    const setup = !policy.keyConfigured ? 'key' : !allowed ? 'paths' : null;
    res.json({ configured: setup === null, setup, connections: rows });
  });
  router.post('/test', async (req, res) => {
    const input = connection(req.body);
    const target = address(input.address);
    await read(target, input.username, input.password, true);
    requireSvnPath(target, await loadRoots());
    res.sendStatus(204);
  });
  router.post('/', async (req, res) => {
    const input = connection(req.body);
    const target = address(input.address);
    await read(target, input.username, input.password, true);
    requireSvnPath(target, await loadRoots());
    const account = owner(res);
    const row = { id: randomUUID(), address: target.href, username: input.username };
    const sealed = sealSecret(serverEnv, context(account, row), input.password);
    const { rows } = await db.query(
      'INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5) ' +
      'ON CONFLICT(account_id,address,username) DO NOTHING RETURNING ' + fields,
      [row.id, account, row.address, row.username, sealed],
    );
    if (!rows.length) throw new HttpError(409, '이미 연결된 SVN 경로와 계정입니다.');
    res.status(201).json(rows[0]);
  });
  router.post('/:id/history', async (req, res) => {
    requireConfig();
    const id = connectionId(req.params.id);
    const account = owner(res);
    const { rows: [row] } = await db.query<Connection>(
      'SELECT ' + fields + ', sealed_password FROM personal_svn_connection WHERE id=$1 AND account_id=$2',
      [id, account],
    );
    if (!row) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    let password: string;
    try { password = z.string().parse(openSecret(serverEnv, context(account, row), row.sealed_password)); }
    catch { throw new HttpError(503, '저장된 SVN 인증 정보를 열 수 없습니다. 연결을 다시 등록하세요.'); }
    const target = address(row.address);
    const revisions = await read(target, row.username, password);
    requireSvnPath(target, await loadRoots());
    const current = await db.query('SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2', [id, account]);
    if (!current.rowCount) throw new HttpError(404, 'SVN 연결이 해제됐거나 변경됐습니다.');
    res.json({ revisions });
  });
  router.delete('/:id', async (req, res) => {
    const result = await db.query('DELETE FROM personal_svn_connection WHERE id=$1 AND account_id=$2', [
      connectionId(req.params.id), owner(res),
    ]);
    if (!result.rowCount) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  return router;
}
