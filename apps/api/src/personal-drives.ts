import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { searchFiles } from './drive-reads.js';
import { oneDrive, oneDriveToken, providerId, safeOneDriveUrl, type OneDriveItem } from './onedrive.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

const callbackPath = '/api/personal-drives/callback';
const stateCookie = 'cibo_personal_drive_state';
const uploadLimit = 16 * 1024 ** 2;
const connectionLimit = 8;
const nonce = () => randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const stateValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const connectionId = z.uuid();

type Actor = { id: string; space_id: number | null; status: string };
type Connection = {
  id: string; account_id: string; provider: 'onedrive'; sealed_token: string;
  root_id: string | null; root_name: string | null;
};
const publicConnection = (entry: Connection) => ({
  id: entry.id, provider: entry.provider, rootName: entry.root_name, configured: entry.root_id !== null,
});
const tokenContext = (entry: Pick<Connection, 'id' | 'account_id'>) =>
  JSON.stringify(['personal-drive', 'onedrive', entry.account_id, entry.id]);
const publicItem = ({ id, name, folder, size }: OneDriveItem) => ({ id, name, folder, size });
const usable = (entry: OneDriveItem) => !entry.remote && (entry.folder || entry.file);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, message);
  return result.data;
}

export function personalDriveRoutes(settings: Settings, sessionDigest: (req: Request) => string) {
  const { db, origin } = settings;
  const env = settings.serverEnv ?? process.env;
  const configured = env.CIBO_STORAGE_BINDING_MODE !== 'recovery' &&
    Boolean(env.CIBO_ONEDRIVE_CLIENT_ID && env.CIBO_ONEDRIVE_CLIENT_SECRET) &&
    /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  const graph = oneDrive({
    clientId: env.CIBO_ONEDRIVE_CLIENT_ID ?? '',
    clientSecret: env.CIBO_ONEDRIVE_CLIENT_SECRET ?? '',
    redirectUri: origin + callbackPath,
  }, settings.personalDriveFetch);
  const router = express.Router();
  const callback = express.Router();
  const cookieOptions = {
    path: callbackPath, secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'lax' as const,
  };
  const actor = (res: Response) => res.locals.personalActor as Actor;
  function requireProvider() {
    if (!configured) throw new HttpError(503, 'OneDrive 연결을 사용할 수 없습니다.');
  }
  const findId = (req: Request) => parse(connectionId, req.params.id, '저장소 연결을 확인하세요.');
  const itemId = (value: unknown) => parse(providerId, value, 'OneDrive 항목을 확인하세요.');
  async function connection(account: Actor, id: string) {
    const { rows: [entry] } = await db.query<Connection>(
      'SELECT p.* FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd=$3',
      [id, account.id, 'active'],
    );
    if (!entry) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
    return entry;
  }
  const accessToken = (entry: Connection) =>
    oneDriveToken.parse(JSON.parse(z.string().parse(openSecret(env, tokenContext(entry), entry.sealed_token))));
  const expiresSoon = (expiresAt: number) => Date.now() + 60000 >= expiresAt;
  async function validToken(entry: Connection) {
    requireProvider();
    const token = accessToken(entry);
    if (!expiresSoon(token.expiresAt)) return token.access;
    return transaction(db, async (tx) => {
      const { rows: [locked] } = await tx.query<Connection>(
        'SELECT p.* FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd=$3 FOR UPDATE OF p',
        [entry.id, entry.account_id, 'active'],
      );
      if (!locked) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
      const current = accessToken(locked);
      if (!expiresSoon(current.expiresAt)) return current.access;
      const fresh = await graph.refresh(current.refresh);
      await tx.query('UPDATE personal_drive_connection SET sealed_token=$2 WHERE id=$1', [
        locked.id, sealSecret(env, tokenContext(locked), JSON.stringify(fresh)),
      ]);
      return fresh.access;
    });
  }

  // Validate the live ancestry, including when a file was moved after search.
  function scope(token: string, signal: AbortSignal) {
    const reads = new Map<string, Promise<OneDriveItem>>();
    const get = (id: string) => {
      const previous = reads.get(id);
      if (previous) return previous;
      const pending = graph.get(token, id, signal);
      reads.set(id, pending);
      return pending;
    };
    return async (root: string, id: string) => {
      const item = await get(id);
      let cursor = item;
      for (let depth = 0; depth < 64; depth++) {
        if (!usable(cursor)) break;
        if (cursor.id === root) return item;
        if (!cursor.parentId || cursor.parentId === cursor.id) break;
        cursor = await get(cursor.parentId);
      }
      throw new HttpError(404, '선택한 OneDrive 폴더의 항목을 찾을 수 없습니다.');
    };
  }

  callback.get('/', async (req, res) => {
    const state = stateValue.safeParse(req.query.state);
    const cookie = req.headers.cookie?.split(';').map(s => s.trim())
      .find(s => s.startsWith(stateCookie + '='))?.slice(stateCookie.length + 1);
    const back = (status: string) => res.redirect(303, origin + '/?personalDrive=' + status);
    if (!configured || !state.success || cookie !== state.data) return back('failed');
    res.clearCookie(stateCookie, cookieOptions);
    const { rows: [pending] } = await db.query<{ account_id: string; session_hash: string; verifier: string }>(
      'DELETE FROM personal_drive_oauth WHERE state_hash=$1 AND expires_at>now() RETURNING account_id,session_hash,verifier',
      [sha256(state.data)],
    );
    if (!pending) return back('failed');
    const active = await db.query(
      "SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.acnt_idntfr=$2 AND s.expry_dt>now() AND a.acnt_stts_cd='active'",
      [pending.session_hash, pending.account_id],
    );
    if (!active.rowCount) return back('failed');
    if (req.query.error === 'access_denied') return back('denied');
    const code = z.string().min(1).max(4096).safeParse(req.query.code);
    if (!code.success) return back('failed');
    try {
      const token = await graph.exchange(code.data, pending.verifier);
      const entry = { id: randomUUID(), account_id: pending.account_id };
      await transaction(db, async (tx) => {
        const current = await tx.query(
          "SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.acnt_idntfr=$2 AND s.expry_dt>now() AND a.acnt_stts_cd='active' FOR UPDATE OF a FOR SHARE OF s",
          [pending.session_hash, pending.account_id],
        );
        if (!current.rowCount) throw new HttpError(403, '연결을 다시 시작하세요.');
        const { rows: [row] } = await tx.query(
          'SELECT count(*)::int AS count FROM personal_drive_connection WHERE account_id=$1',
          [entry.account_id],
        );
        if (row.count >= connectionLimit) throw new HttpError(409, '연결 가능한 저장소 수를 초과했습니다.');
        await tx.query(
          "INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token) VALUES($1,$2,'onedrive',$3)",
          [entry.id, entry.account_id, sealSecret(env, tokenContext(entry), JSON.stringify(token))],
        );
      });
      return back('connected');
    } catch {
      return back('failed');
    }
  });

  router.use((_req, res, next) => {
    const user = res.locals.user as Actor;
    if (user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    res.locals.personalActor = user;
    next();
  });

  const connections = async (user: Actor) => (await db.query<Connection>(
    'SELECT p.* FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.account_id=$1 AND a.acnt_stts_cd=$2 ORDER BY p.created_at,p.id',
    [user.id, 'active'],
  )).rows;
  router.get('/', async (_req, res) => {
    res.json({ providers: [{ id: 'onedrive', configured }], connections: (await connections(actor(res))).map(publicConnection) });
  });

  router.post('/start', async (req, res) => {
    if (req.body?.provider !== 'onedrive') throw new HttpError(400, '지원하는 플러그인을 선택하세요.');
    requireProvider();
    const user = actor(res);
    if ((await connections(user)).length >= connectionLimit)
      throw new HttpError(409, '개인 드라이브 연결은 최대 8개까지 추가할 수 있습니다.');
    const state = nonce(), verifier = nonce();
    await transaction(db, async (tx) => {
      await tx.query('DELETE FROM personal_drive_oauth WHERE expires_at<=now() OR session_hash=$1', [sessionDigest(req)]);
      await tx.query(
        "INSERT INTO personal_drive_oauth VALUES($1,$2,$3,$4,now()+interval '10 minutes')",
        [sha256(state), user.id, sessionDigest(req), verifier],
      );
    });
    res.cookie(stateCookie, state, { ...cookieOptions, maxAge: 600000 });
    res.json({ url: graph.authorize(state, createHash('sha256').update(verifier).digest('base64url')) });
  });

  router.get('/search', async (req, res) => {
    const question = parse(z.string().trim().min(1).max(200), req.query.q, '검색어를 확인하세요.');
    const user = actor(res);
    const personal = (await connections(user)).filter(entry => entry.root_id !== null);
    const failures: { source: string; reason: string }[] = [];
    const team = user.space_id
      ? searchFiles(db, user.space_id, question, 20).then((hits) => hits.map((hit) => ({
          id: hit.id as string, name: hit.name as string, location: (hit.location as string[]) ?? [],
          href: '/api/files/' + hit.id, source: (hit.location as string[] | undefined)?.[0] ?? 'Cibo Drive',
        }))).catch(() => { failures.push({ source: 'Cibo Drive', reason: '팀 저장소를 검색하지 못했습니다.' }); return []; })
      : Promise.resolve([]);
    const matches = await Promise.all(personal.map(async (entry) => {
      const source = 'OneDrive · ' + entry.root_name;
      const results: { id: string; name: string; location: string[]; source: string; href: string }[] = [];
      try {
        const token = await validToken(entry);
        const signal = AbortSignal.timeout(12000);
        const root = entry.root_id!;
        const found = await graph.search(token, root, question, signal);
        const verify = scope(token, signal);
        for (const entryFound of found.entries) {
          if (!usable(entryFound) || !entryFound.file) continue;
          try {
            const current = await verify(root, entryFound.id);
            if (!current.file) continue;
            results.push({
              id: current.id, name: current.name, location: [entry.root_name!], source,
              href: '/api/personal-drives/' + entry.id + '/open?item=' + encodeURIComponent(current.id),
            });
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 404) throw error;
          }
        }
      } catch {
        failures.push({
          source,
          reason: results.length ? '일부 OneDrive 검색 결과만 확인했습니다.' : 'OneDrive를 검색하지 못했습니다. 연결 상태를 확인하세요.',
        });
      }
      return results;
    }));
    res.json({ results: [...await team, ...matches.flat()], failures });
  });

  router.get('/:id/folder', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const selecting = req.query.select === '1';
    if (selecting && entry.root_id)
      throw new HttpError(409, '이미 선택한 폴더가 있습니다.');
    const root = selecting ? await graph.get(token, null, signal) : null;
    const anchor = root?.id ?? entry.root_id;
    if (!anchor) throw new HttpError(409, '먼저 개인 드라이브 폴더를 선택하세요.');
    const id = req.query.folder === undefined ? anchor : itemId(req.query.folder);
    const position = await scope(token, signal)(anchor, id);
    if (!position.folder) throw new HttpError(404, 'OneDrive 폴더를 찾을 수 없습니다.');
    const cursor = parse(z.string().min(1).max(2048).optional(), req.query.cursor, '페이지 위치를 확인하세요.');
    const listed = await graph.list(token, id, cursor, signal);
    res.json({
      current: publicItem(position), parentId: position.id === anchor ? null : position.parentId,
      entries: listed.entries.filter(item => usable(item) && item.parentId === id && (!selecting || item.folder)).map(publicItem),
      cursor: listed.cursor,
    });
  });

  router.post('/:id/root', async (req, res) => {
    const user = actor(res);
    const entry = await connection(user, findId(req));
    if (entry.root_id) throw new HttpError(409, '이미 선택한 폴더가 있습니다.');
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const root = await graph.get(token, null, signal);
    const chosen = await scope(token, signal)(root.id, itemId(req.body?.folder));
    if (!chosen.folder) throw new HttpError(400, '연결할 폴더를 선택하세요.');
    const { rows: [selected] } = await db.query<Connection>(
      'UPDATE personal_drive_connection SET root_id=$3,root_name=$4 WHERE id=$1 AND account_id=$2 AND root_id IS NULL RETURNING *',
      [entry.id, user.id, chosen.id, chosen.name],
    );
    if (!selected) throw new HttpError(409, '연결 상태가 변경됐습니다. 목록을 새로고침하세요.');
    res.json(publicConnection(selected));
  });

  router.get('/:id/open', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    if (!entry.root_id) throw new HttpError(409, '먼저 개인 드라이브 폴더를 선택하세요.');
    const token = await validToken(entry);
    const item = await scope(token, AbortSignal.timeout(12000))(entry.root_id, itemId(req.query.item));
    const link = safeOneDriveUrl(item.webUrl);
    if (!item.file || !link) throw new HttpError(404, 'OneDrive에서 원문을 열 수 없습니다.');
    res.set('Referrer-Policy', 'no-referrer').redirect(303, link);
  });

  router.post('/:id/upload', express.raw({ type: 'application/octet-stream', limit: uploadLimit }), async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    if (!entry.root_id) throw new HttpError(409, '먼저 개인 드라이브 폴더를 선택하세요.');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, '업로드할 파일을 선택하세요.');
    const token = await validToken(entry);
    const folder = req.query.folder === undefined ? entry.root_id : itemId(req.query.folder);
    const target = await scope(token, AbortSignal.timeout(12000))(entry.root_id, folder);
    if (!target.folder) throw new HttpError(404, '업로드할 OneDrive 폴더를 찾을 수 없습니다.');
    const saved = await graph.upload(token, target.id, nameOf(req.query.name), req.body, AbortSignal.timeout(60000));
    res.status(201).json(publicItem(saved));
  });

  router.delete('/:id', async (req, res) => {
    const deleted = await db.query('DELETE FROM personal_drive_connection WHERE id=$1 AND account_id=$2', [
      findId(req), actor(res).id,
    ]);
    if (!deleted.rowCount) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  return { callback, router };
}
