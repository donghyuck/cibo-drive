import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express, { type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { searchFiles } from './drive-reads.js';
import { oneDrive, oneDrivePreviewLimit, oneDrivePreviewType, oneDriveToken, outsideOneDriveFolder, providerId, safeOneDriveUrl, type OneDriveItem } from './onedrive.js';
import { foldedName, recentPersonalUploadMatches, rememberPersonalUpload, rememberVerifiedUploadParents } from './personal-upload-search.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

const callbackPath = '/api/personal-drives/callback';
const stateCookie = 'cibo_personal_drive_state';
const uploadLimit = 16 * 1024 ** 2;
const connectionLimit = 8;
const folderLimit = 8;
const nonce = () => randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const stateValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const connectionId = z.uuid();

type Actor = { id: string; space_id: number | null; status: string };
type DriveRoot = { id: string; name: string };
type PersonalMatch = { id: string; name: string; location: string[]; source: string; href: string };
type Connection = {
  id: string; account_id: string; provider: 'onedrive'; sealed_token: string;
  root_id: string | null; root_name: string | null; additional_roots: DriveRoot[];
};
const connectionFields = 'p.id,p.account_id,p.provider,p.sealed_token,p.root_id,p.root_name,p.additional_roots';
const selectedFolders = (entry: Connection): DriveRoot[] => entry.root_id === null
  ? [] : [{ id: entry.root_id, name: entry.root_name! }, ...entry.additional_roots];
const publicConnection = (entry: Connection) => ({
  id: entry.id, provider: entry.provider, rootName: entry.root_name, configured: entry.root_id !== null,
  roots: selectedFolders(entry),
});
const tokenContext = (entry: Pick<Connection, 'id' | 'account_id'>) =>
  JSON.stringify(['personal-drive', 'onedrive', entry.account_id, entry.id]);
const publicItem = ({ id, name, folder, size, mimeType, createdAt, modifiedAt }: OneDriveItem) => ({
  id, name, folder, size, mimeType, createdAt, modifiedAt,
  preview: size !== null && size <= oneDrivePreviewLimit ? oneDrivePreviewType(mimeType) : null,
});
const trashVersion = (entry: OneDriveItem) => entry.folder
  ? entry.contentVersion ?? (entry.childCount === 0 ? entry.version : null)
  : entry.version;
const usable = (entry: OneDriveItem) => !entry.remote && (entry.folder || entry.file);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, message);
  return result.data;
}

function limitProviderReads(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  const run = async <T>(read: () => Promise<T>) => {
    if (active >= max) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    try { return await read(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  return { run, available: () => active < max - 1 };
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
  const recentSearchHints = new Map<string, { parents: string[]; candidates: string[]; until: number }>();
  const cookieOptions = {
    path: callbackPath, secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'lax' as const,
  };
  const actor = (res: Response) => res.locals.personalActor as Actor;
  function requireProvider() {
    if (!configured) throw new HttpError(503, 'OneDrive 연결을 사용할 수 없습니다.');
  }
  const findId = (req: Request) => parse(connectionId, req.params.id, '저장소 연결을 확인하세요.');
  const itemId = (value: unknown) => parse(providerId, value, 'OneDrive 항목을 확인하세요.');
  async function connection(account: Actor, id: string, tx?: PoolClient) {
    const { rows: [entry] } = await (tx ?? db).query<Connection>(
      `SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd=$3` +
        (tx ? ' FOR UPDATE OF p FOR SHARE OF a' : ''),
      [id, account.id, 'active'],
    );
    if (!entry) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
    return entry;
  }
  function selectedRoot(entry: Connection, value: unknown) {
    const roots = selectedFolders(entry);
    if (!roots.length) throw new HttpError(409, '먼저 개인 드라이브 폴더를 선택하세요.');
    if (value === undefined) return roots[0];
    const id = itemId(value);
    const root = roots.find(folder => folder.id === id);
    if (!root) throw new HttpError(404, '연결된 OneDrive 폴더를 찾을 수 없습니다.');
    return root;
  }
  async function lockConnectedFolders(accountId: string, tx: PoolClient) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 857129))', [accountId]);
  }
  async function changeFolders(user: Actor, id: string, update: (roots: DriveRoot[]) => DriveRoot[]) {
    return transaction(db, async (tx) => {
      await lockConnectedFolders(user.id, tx);
      const entry = await connection(user, id, tx);
      const [first, ...rest] = update(selectedFolders(entry));
      const { rows: [updated] } = await tx.query<Connection>(
        `UPDATE personal_drive_connection p SET root_id=$2,root_name=$3,additional_roots=$4
          WHERE p.id=$1 RETURNING ${connectionFields}`,
        [entry.id, first?.id ?? null, first?.name ?? null, JSON.stringify(rest)],
      );
      return publicConnection(updated);
    });
  }
  const accessToken = (entry: Connection) =>
    oneDriveToken.parse(JSON.parse(z.string().parse(openSecret(env, tokenContext(entry), entry.sealed_token))));
  const expiresSoon = (expiresAt: number) => Date.now() + 60000 >= expiresAt;
  function hasWriteScope(token: ReturnType<typeof accessToken>) {
    // Older tokens were issued by the same Files.ReadWrite request without retaining the granted scope.
    return token.scope === undefined || token.scope.split(/\s+/).some(value =>
      /^(?:https:\/\/graph\.microsoft\.com\/)?Files\.ReadWrite(?:\.All)?$/i.test(value));
  }
  async function validDriveToken(entry: Connection) {
    requireProvider();
    const token = accessToken(entry);
    if (!expiresSoon(token.expiresAt)) return token;
    return transaction(db, async (tx) => {
      const { rows: [locked] } = await tx.query<Connection>(
        `SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd=$3 FOR UPDATE OF p`,
        [entry.id, entry.account_id, 'active'],
      );
      if (!locked) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
      const current = accessToken(locked);
      if (!expiresSoon(current.expiresAt)) return current;
      const fresh = await graph.refresh(current.refresh);
      await tx.query('UPDATE personal_drive_connection SET sealed_token=$2 WHERE id=$1', [
        locked.id, sealSecret(env, tokenContext(locked), JSON.stringify(fresh)),
      ]);
      return fresh;
    });
  }
  async function validToken(entry: Connection, requireWrite = false) {
    const token = await validDriveToken(entry);
    if (requireWrite && !hasWriteScope(token)) throw new HttpError(403, 'OneDrive 쓰기 권한을 확인할 수 없습니다.');
    return token.access;
  }

  // Validate the live ancestry, including when a file was moved after search.
  function scope(token: string, signal: AbortSignal, read = (id: string) => graph.get(token, id, signal), usePathExclusion = false) {
    const reads = new Map<string, Promise<OneDriveItem>>();
    const speculative = new Map<string, Promise<OneDriveItem>>();
    const get = (id: string) => {
      const previous = reads.get(id);
      if (previous) return previous;
      const early = speculative.get(id);
      speculative.delete(id);
      const pending = early ? early.catch(error => {
        if (signal.aborted || (error instanceof HttpError && error.status !== 502)) throw error;
        return read(id);
      }) : read(id);
      reads.set(id, pending);
      return pending;
    };
    const verify = async (root: string, id: string) => {
      const [item, folder] = await Promise.all([
        get(id),
        usePathExclusion ? get(root).catch(() => null) : null,
      ]);
      // Live paths can rule a candidate out. Only matching ancestor IDs grant access.
      if (folder && outsideOneDriveFolder(item, folder))
        throw new HttpError(404, '선택한 OneDrive 폴더의 항목을 찾을 수 없습니다.');
      let cursor = item;
      for (let depth = 0; depth < 64; depth++) {
        if (!usable(cursor)) break;
        if (cursor.id === root) return item;
        if (!cursor.parentId || cursor.parentId === cursor.id) break;
        cursor = await get(cursor.parentId);
      }
      throw new HttpError(404, '선택한 OneDrive 폴더의 항목을 찾을 수 없습니다.');
    };
    return Object.assign(verify, {
      rememberChildren(parentId: string, children: OneDriveItem[]) {
        for (const child of children) {
          if (child.parentId === parentId && usable(child) && !reads.has(child.id))
            reads.set(child.id, Promise.resolve(child));
        }
      },
      prefetch(ids: string[], available: () => boolean) {
        for (const id of ids) {
          if (signal.aborted || !available()) break;
          if (reads.has(id) || speculative.has(id)) continue;
          const pending = read(id);
          speculative.set(id, pending);
          void pending.catch(() => {});
        }
      },
    });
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

  const connections = async (user: Actor, tx?: PoolClient) => (await (tx ?? db).query<Connection>(
    `SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.account_id=$1 AND a.acnt_stts_cd=$2 ORDER BY p.created_at,p.id`,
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

  router.get('/trash', async (req, res) => {
    const user = actor(res);
    res.set('Cache-Control', 'private, no-store');
    if (!configured) return res.json({items:[],nextOffset:null,partial:false});
    const offset = parse(z.coerce.number().int().min(0).max(100000), req.query.offset ?? 0, '페이지 위치를 확인하세요.');
    const pageSize = 20;
    const {rows} = await db.query<{connection_id:string; item_id:string; root_id:string; name:string; is_folder:boolean; trashed_at:Date}>(`
      SELECT p.id AS connection_id,t.item_id,t.root_id,t.name,t.is_folder,t.trashed_at
      FROM personal_drive_connection p
      JOIN user_acnt a ON a.acnt_idntfr=p.account_id
      CROSS JOIN LATERAL jsonb_to_recordset(p.recent_trash)
        AS t(item_id text,root_id text,name text,is_folder boolean,trashed_at timestamptz)
      WHERE p.account_id=$1 AND a.acnt_stts_cd='active'
        AND (p.root_id=t.root_id OR p.additional_roots @> jsonb_build_array(jsonb_build_object('id',t.root_id)))
        AND t.trashed_at>now()-interval '30 days'
      ORDER BY t.trashed_at DESC,p.id,t.item_id LIMIT $2 OFFSET $3`, [user.id,pageSize+1,offset]);
    const tokens = new Map<string, Promise<Connection & {access:string}>>();
    const reads = limitProviderReads(5);
    const signal = AbortSignal.timeout(12000);
    let partial = false;
    const confirmed = await Promise.all(rows.slice(0,pageSize).map(row => reads.run(async () => {
      try {
        let token = tokens.get(row.connection_id);
        if (!token) {
          token = connection(user,row.connection_id).then(async entry=>({...entry,access:await validToken(entry)}));
          tokens.set(row.connection_id,token);
        }
        const entry = await token;
        const root = selectedRoot(entry,row.root_id);
        if (!await graph.isInRecycleBin(entry.access,row.item_id,signal)) return null;
        return {id:row.connection_id+':'+row.item_id,name:row.name,folder:row.is_folder,rootName:root.name,trashedAt:row.trashed_at};
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) partial = true;
        return null;
      }
    })));
    res.json({
      items:confirmed.filter(item=>item !== null),
      nextOffset:rows.length > pageSize ? offset + pageSize : null,
      partial,
    });
  });

  router.get('/search', async (req, res) => {
    const question = parse(z.string().trim().min(1).max(200), req.query.q, '검색어를 확인하세요.');
    const nameQuery = foldedName(question);
    const user = actor(res);
    const [registered, uploads] = await Promise.all([connections(user), recentPersonalUploadMatches(db, user.id, nameQuery)]);
    const scopedConnection=req.query.connection===undefined?undefined:parse(connectionId,req.query.connection,'연결을 확인하세요.');
    const scopedRoot=scopedConnection?itemId(req.query.root):undefined;
    const personal = registered.filter(entry => entry.root_id !== null && (!scopedConnection || entry.id===scopedConnection));
    if(scopedConnection && !personal.length)throw new HttpError(404,'연결을 찾을 수 없습니다.');
    const failures: { source: string; reason: string }[] = [];
    const streaming = req.query.stream === '1';
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    if (streaming) {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store, no-transform' });
      res.flushHeaders();
    }
    const emit = (results: PersonalMatch[], done = false) => {
      if (!streaming || res.destroyed || res.writableEnded || (!done && !results.length)) return;
      res.write('data: ' + JSON.stringify({ results, failures: done ? failures : [], done }) + '\n\n');
    };
    const streamedPersonal = new Set<string>();
    const reads = limitProviderReads(6);
    const team = !scopedConnection && user.space_id
      ? searchFiles(db, user.space_id, question, 20).then((hits) => hits.map((hit) => ({
          id: hit.id as string, name: hit.name as string, location: (hit.location as string[]) ?? [],
          href: '/api/files/' + hit.id, source: (hit.location as string[] | undefined)?.[0] ?? 'Cibo Drive',
        }))).catch(() => { failures.push({ source: 'Cibo Drive', reason: '팀 저장소를 검색하지 못했습니다.' }); return []; })
      : Promise.resolve([]);
    const teamResults = team.then(results => { emit(results); return results; });
    const matches = await Promise.all(personal.map(async (entry) => {
      const roots = scopedRoot?[selectedRoot(entry,scopedRoot)]:selectedFolders(entry);
      const failureFor = (root: DriveRoot, partial: boolean) => failures.push({
        source: 'OneDrive · ' + root.name,
        reason: partial ? '일부 OneDrive 검색 결과만 확인했습니다.' : 'OneDrive를 검색하지 못했습니다. 연결 상태를 확인하세요.',
      });
      let token: string;
      try {
        token = await validToken(entry);
      } catch {
        roots.forEach(root => failureFor(root, false));
        return [];
      }
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(12000)]);
      const verify = scope(token, signal, id => reads.run(() => graph.get(token, id, signal)), true);
      const updatedParents: { root_id: string; item_id: string; parent_id: string }[] = [];
      const byRoot = await Promise.all(roots.map(async (root) => {
        const key = JSON.stringify([user.id, entry.id, root.id, sha256(nameQuery)]);
        const hints = recentSearchHints.get(key);
        const warm = hints && hints.until > Date.now() ? hints : undefined;
        let awaitingIndex = true;
        const prefetchCandidates = () => {
          if (warm && awaitingIndex) verify.prefetch(warm.candidates, reads.available);
        };
        const parentIds = new Set<string>();
        const recentUploads = uploads.filter(upload => upload.connection_id === entry.id && upload.root_id === root.id);
        const recordedParents = [...new Set(recentUploads.map(upload => upload.parent_id)
          .filter((id): id is string => id !== null && id !== root.id && providerId.safeParse(id).success))];
        const results = new Map<string, PersonalMatch>();
        const add = (item: OneDriveItem) => {
          const query = new URLSearchParams({ root: root.id, item: item.id });
          const hit = {
            ...(scopedConnection?publicItem(item):{}),
            id: item.id, name: item.name, location: [root.name], source: 'OneDrive · ' + root.name,
            href: '/api/personal-drives/' + entry.id + '/open?' + query,
          };
          results.set(item.id, hit);
          if (streaming) {
            const key = entry.id + '/' + item.id;
            if (!streamedPersonal.has(key)) {
              streamedPersonal.add(key);
              emit([hit]);
            }
          }
        };
        const check = async (id: string, upload?: (typeof recentUploads)[number]) => {
          try {
            const current = await verify(root.id, id);
            if (current.file && (!upload || foldedName(current.name).includes(nameQuery))) {
              add(current);
              if (upload) {
                if (current.parentId && current.parentId !== root.id) parentIds.add(current.parentId);
                if (current.parentId && current.parentId !== upload.parent_id)
                  updatedParents.push({ root_id: root.id, item_id: id, parent_id: current.parentId });
                prefetchCandidates();
              }
            }
            return false;
          } catch (error) {
            return !(error instanceof HttpError) || error.status !== 404;
          }
        };
        // Start the newest upload and its ancestry before older receipts can fill the read queue.
        const [latest, ...olderUploads] = recentUploads;
        const latestCheck = latest && check(latest.item_id, latest);
        const latestParent = recordedParents.filter(parent => parent === latest?.parent_id);
        const parents = [...new Set([...latestParent, ...(warm?.parents ?? []), ...recordedParents])];
        verify.prefetch(parents.slice(0, 2), reads.available);

        // One live page can supply metadata for many uploads into the same folder.
        // Missing entries still get an individual read, including files on later pages or moved since upload.
        const parentPages = new Map<string, Promise<void>>();
        for (const parent of recordedParents.filter(parent =>
          olderUploads.filter(upload => upload.parent_id === parent).length >= 3).slice(0, 2)) {
          if (!reads.available()) break;
          const listSignal = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
          parentPages.set(parent, reads.run(async () => {
            const { entries } = await graph.list(token, parent, undefined, listSignal);
            verify.rememberChildren(parent, entries);
          }).catch(() => {}));
        }
        const olderById = new Map(olderUploads.map(upload => [upload.item_id, upload]));
        const verifyAfterPage = (id: string, upload?: (typeof recentUploads)[number]) => {
          const parent = olderById.get(id)?.parent_id;
          const page = parent && parentPages.get(parent);
          return page ? page.then(() => check(id, upload)) : check(id, upload);
        };
        const recentSearch = Promise.all([latestCheck, ...olderUploads.map(upload => verifyAfterPage(upload.item_id, upload))]);
        const listSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const direct = graph.list(token, root.id, undefined, listSignal).then(({ entries }) => {
          for (const item of entries) {
            if (usable(item) && item.file && item.parentId === root.id && foldedName(item.name).includes(nameQuery)) add(item);
          }
        }).catch(() => {});
        let providerOrder: string[] = [];
        const indexed = graph.search(token, root.id, question, signal).then(async ({ entries }) => {
          awaitingIndex = false;
          providerOrder = entries.filter(hit => usable(hit) && hit.file).map(hit => hit.id);
          const checked = await Promise.all(providerOrder.map(id => verifyAfterPage(id)));
          return checked.some(Boolean);
        }).catch(() => {
          awaitingIndex = false;
          return true;
        });
        if (warm) {
          queueMicrotask(prefetchCandidates);
          void recentSearch.then(prefetchCandidates);
        }
        const [, recentChecks, indexFailed] = await Promise.all([direct, recentSearch, indexed]);
        if (!signal.aborted) {
          const parents = [...parentIds].slice(0, 2);
          const candidates = [...new Set(providerOrder)].filter(id => !parents.includes(id)).slice(0, 4 - parents.length);
          recentSearchHints.delete(key);
          if (parents.length || candidates.length) {
            if (recentSearchHints.size >= 128)
              recentSearchHints.delete(recentSearchHints.keys().next().value!);
            recentSearchHints.set(key, { parents, candidates, until: Date.now() + 60_000 });
          }
        }
        if (indexFailed || recentChecks.some(Boolean)) failureFor(root, results.size > 0);
        const ranked = new Set(providerOrder);
        return [
          ...[...results.values()].filter(hit => !ranked.has(hit.id)),
          ...[...ranked].flatMap(id => {
            const hit = results.get(id);
            return hit ? [hit] : [];
          }),
        ];
      }));
      if (updatedParents.length && !signal.aborted) {
        await rememberVerifiedUploadParents(db, entry.id, user.id, updatedParents).catch(() => {
          console.warn('OneDrive upload parent lookup metadata could not be updated');
        });
      }
      const unique = new Map<string, PersonalMatch>();
      for (const hit of byRoot.flat()) {
        if (!unique.has(hit.id)) unique.set(hit.id, hit);
      }
      return [...unique.values()];
    }));
    const results = [...await teamResults, ...matches.flat()];
    if (streaming) {
      emit(results, true);
      res.end();
    } else res.json({ results, failures });
  });

  async function connectedFolderAncestors(user: Actor, current: Connection, anchor: string, token: string, signal: AbortSignal, tx?: PoolClient) {
    const protectedIds = new Set([anchor]);
    const roots = [current, ...(await connections(user, tx)).filter(entry=>entry.id !== current.id)]
      .flatMap(entry=> selectedFolders(entry).map(root=>({id:root.id, current:entry.id === current.id})));
    for (const root of roots) {
      let id: string | null = root.id;
      const path = new Set<string>();
      while (id && !protectedIds.has(id)) {
        if (path.size >= 64 || path.has(id))
          throw new HttpError(409, '연결된 OneDrive 폴더의 경로를 확인할 수 없습니다.');
        // An account can have connections to different Microsoft drives.
        const item: OneDriveItem | null = await graph.get(token, id, signal).catch(error => {
          if (!root.current && path.size === 0 && error instanceof HttpError &&
              (error.status === 404 || error.status === 403)) return null;
          throw error;
        });
        if (!item) break;
        if (!item.folder || item.remote || item.id !== id)
          throw new HttpError(409, '연결된 OneDrive 폴더의 경로를 확인할 수 없습니다.');
        path.add(id);
        id = item.parentId;
      }
      for (const ancestor of path) protectedIds.add(ancestor);
    }
    return protectedIds;
  }

  router.get('/:id/folder', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const selecting = req.query.select === '1';
    const anchor = selecting ? (await graph.get(token, null, signal)).id : selectedRoot(entry, req.query.root).id;
    const id = req.query.folder === undefined ? anchor : itemId(req.query.folder);
    const position = await scope(token, signal)(anchor, id);
    if (!position.folder) throw new HttpError(404, 'OneDrive 폴더를 찾을 수 없습니다.');
    const cursor = parse(z.string().min(1).max(2048).optional(), req.query.cursor, '페이지 위치를 확인하세요.');
    const listed = await graph.list(token, id, cursor, signal);
    const entries = listed.entries.filter(item => usable(item) && item.parentId === id && (!selecting || item.folder));
    const protectedIds = !selecting && entries.some(item => item.folder && trashVersion(item))
      ? await connectedFolderAncestors(actor(res), entry, anchor, token, signal).catch(() => null)
      : null;
    res.json({
      current: publicItem(position), parentId: position.id === anchor ? null : position.parentId,
      entries: entries.map(item => ({
        ...publicItem(item),
        trashVersion: !selecting && item.parentDriveId &&
          (!position.parentDriveId || position.parentDriveId === item.parentDriveId) &&
          (item.folder ? protectedIds && !protectedIds.has(item.id) : item.file) ? trashVersion(item) : null,
      })),
      cursor: listed.cursor,
    });
  });

  router.post('/:id/root', async (req, res) => {
    const user = actor(res);
    const entry = await connection(user, findId(req));
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const root = await graph.get(token, null, signal);
    const chosen = await scope(token, signal)(root.id, itemId(req.body?.folder));
    if (!chosen.folder) throw new HttpError(400, '연결할 폴더를 선택하세요.');
    res.json(await changeFolders(user, entry.id, roots => {
      if (roots.some(folder => folder.id === chosen.id)) return roots;
      if (roots.length >= folderLimit) throw new HttpError(409, '계정당 OneDrive 폴더를 최대 8개까지 연결할 수 있습니다.');
      return [...roots, { id: chosen.id, name: chosen.name }];
    }));
  });

  router.delete('/:id/root', async (req, res) => {
    const id = itemId(req.query.root);
    res.json(await changeFolders(actor(res), findId(req), roots => roots.filter(root => root.id !== id)));
  });

  async function openedItem(req: Request, res: Response, requireWrite = false) {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validToken(entry, requireWrite);
    const signal = AbortSignal.timeout(12000);
    const item = await scope(token, signal)(root.id, itemId(req.query.item));
    return { item, token, signal, rootId:root.id };
  }

  async function openedFile(req: Request, res: Response) {
    const opened = await openedItem(req, res);
    if (!opened.item.file) throw new HttpError(404, 'OneDrive 파일을 찾을 수 없습니다.');
    return opened;
  }

  async function isOnPersonalDrive(token: string, item: OneDriveItem, signal: AbortSignal) {
    if (!item.parentDriveId && !item.folder) return false;
    const driveId = await graph.personalDriveId(token, signal);
    if (!driveId) return false;
    if (item.parentDriveId) return item.parentDriveId === driveId;
    return item.id === (await graph.get(token, null, signal)).id;
  }

  router.get('/:id/permissions', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validDriveToken(entry);
    const signal = AbortSignal.timeout(12000);
    const item = await scope(token.access, signal)(root.id, root.id);
    const writable = hasWriteScope(token) && await isOnPersonalDrive(token.access, item, signal);
    res.set('Cache-Control', 'private, no-store').json({canRead:true, canCreateFiles:writable, canCreateFolders:writable, canTrashFiles:writable,canEditFiles:writable});
  });

  router.post('/:id/folders', async (req, res) => {
    const user = actor(res);
    const entry = await connection(user, findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validToken(entry, true);
    const signal = AbortSignal.timeout(12000);
    const parent = await scope(token, signal)(root.id, itemId(req.body?.parent));
    if (!parent.folder || !await isOnPersonalDrive(token, parent, signal))
      throw new HttpError(403, 'OneDrive 폴더 생성 권한을 확인할 수 없습니다.');
    const created = await transaction(db, async tx => {
      const current = await connection(user, entry.id, tx);
      selectedRoot(current, root.id);
      return graph.createFolder(token, parent.id, req.body?.name, signal);
    });
    res.status(201).json(publicItem(created));
  });

  async function trashItem(req: Request, res: Response, folder: boolean) {
    const {item, token, signal, rootId} = await openedItem(req, res, true);
    if (folder ? !item.folder : !item.file || item.folder)
      throw new HttpError(404, 'OneDrive 항목을 찾을 수 없습니다.');
    const version = trashVersion(item);
    if (!version || !await isOnPersonalDrive(token, item, signal))
      throw new HttpError(403, '이 OneDrive 항목의 휴지통 이동 권한을 확인할 수 없습니다.');
    if (req.get('If-Match') !== version)
      throw new HttpError(409, 'OneDrive 항목이 변경됐습니다. 다시 선택하세요.');
    const user = actor(res);
    await transaction(db, async tx => {
      if (folder) await lockConnectedFolders(user.id, tx);
      const current = await connection(user, findId(req), tx);
      selectedRoot(current, rootId);
      if (folder) {
        if ((await connectedFolderAncestors(user, current, rootId, token, signal, tx)).has(item.id))
          throw new HttpError(409, '연결된 폴더와 그 상위 폴더는 휴지통으로 이동할 수 없습니다.');
        if (!item.contentVersion) {
          const children = await graph.list(token, item.id, undefined, signal);
          if (children.entries.length || children.cursor)
            throw new HttpError(409, '폴더 내용이 변경됐습니다. 다시 선택하세요.');
        }
      }
      await tx.query(`UPDATE personal_drive_connection AS p
        SET recent_trash=jsonb_build_array(jsonb_build_object(
          'item_id',$2::text,'root_id',$3::text,'name',$4::text,'is_folder',$5::boolean,'trashed_at',now()
        )) || COALESCE((
          SELECT jsonb_agg(t.record ORDER BY t.position)
          FROM jsonb_array_elements(p.recent_trash) WITH ORDINALITY AS t(record,position)
          WHERE t.record->>'item_id'<>$2 AND (t.record->>'trashed_at')::timestamptz>now()-interval '30 days'
        ), '[]'::jsonb)
        WHERE p.id=$1`, [current.id,item.id,rootId,item.name,folder]);
      await graph.trashItem(token, item.id, version, signal);
    });
    res.sendStatus(204);
  }

  router.delete('/:id/file', (req, res) => trashItem(req, res, false));
  router.delete('/:id/folder', (req, res) => trashItem(req, res, true));

  router.get('/:id/open', async (req, res) => {
    const { item } = await openedFile(req, res);
    const link = safeOneDriveUrl(item.webUrl);
    if (!link) throw new HttpError(404, 'OneDrive에서 원문을 열 수 없습니다.');
    res.set('Referrer-Policy', 'no-referrer').redirect(303, link);
  });

  async function sendPreview(response: globalThis.Response, res: Response, type: string, limit: number) {
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(413, '미리보기의 크기 제한을 초과했습니다.');
    }
    let received = 0;
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > limit) callback(new Error('OneDrive preview size limit exceeded'));
        else callback(null, chunk);
      },
    });
    res.set({
      'Content-Type': type, 'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'self'",
    });
    await pipeline(response.body!, sizeLimit, res);
  }

  router.post('/:id/file-change',async(req,res)=>{
    const {item,token,rootId,signal}=await openedItem(req,res,true);
    if(!item.file || !await isOnPersonalDrive(token,item,signal))throw new HttpError(403,'이 파일을 변경할 수 없습니다.');
    const version=trashVersion(item);
    if(!version || req.get('If-Match')!==version)throw new HttpError(409,'파일이 변경됐습니다. 다시 선택하세요.');
    const change=parse(z.union([z.object({name:z.string()}).strict(),z.object({parent:providerId}).strict()]),req.body,'파일 이름 또는 대상 폴더를 확인하세요.');
    let patch:{name:string}|{parentReference:{id:string}};
    if('name' in change){
      const name=nameOf(change.name);
      if(/["*:<>?|]/.test(name)||name.endsWith('.'))throw new HttpError(400,'OneDrive에 사용할 수 있는 파일 이름을 입력하세요.');
      patch={name};
    }else{
      const dest=await scope(token,signal)(rootId,change.parent);
      if(!dest.folder || !await isOnPersonalDrive(token,dest,signal))throw new HttpError(403,'이 폴더로 이동할 수 없습니다.');
      patch={parentReference:{id:dest.id}};
    }
    await transaction(db,async tx=>{
      const current=await connection(actor(res),findId(req),tx);
      selectedRoot(current,rootId);
      await graph.changeFile(token,item.id,version,patch,signal);
    });
    res.sendStatus(204);
  });

  router.get('/:id/download', async (req,res)=>{
    const {item,token}=await openedFile(req,res);
    const disconnected=new AbortController();
    res.once('close',()=>disconnected.abort());
    const signal=AbortSignal.any([disconnected.signal,AbortSignal.timeout(10*60*1000)]);
    const response=await graph.content(token,item.id,signal);
    res.attachment(item.name).set({'Content-Type':'application/octet-stream','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    await pipeline(response.body!,res);
  });

  router.get('/:id/thumbnail', async (req, res) => {
    const { item, token, signal } = await openedFile(req, res);
    const response = await graph.thumbnail(token, item.id, req.query.size === 'medium', signal);
    await sendPreview(response, res, response.headers.get('content-type')!, 1024 ** 2);
  });

  router.get('/:id/preview', async (req, res) => {
    const { item, token, signal } = await openedFile(req, res);
    if (!oneDrivePreviewType(item.mimeType) || item.size === null || item.size > oneDrivePreviewLimit)
      throw new HttpError(415, '이 파일은 OneDrive에서 원문을 열어보세요.');
    const response = await graph.content(token, item.id, signal);
    const type = response.headers.get('content-type')?.split(';')[0];
    if (type && type !== 'application/octet-stream' && type !== item.mimeType) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(415, 'OneDrive 미리보기 파일 형식을 확인할 수 없습니다.');
    }
    await sendPreview(response, res, item.mimeType!, oneDrivePreviewLimit);
  });

  router.post('/:id/upload', express.raw({ type: 'application/octet-stream', limit: uploadLimit }), async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, '업로드할 파일을 선택하세요.');
    const token = await validToken(entry);
    const folder = req.query.folder === undefined ? root.id : itemId(req.query.folder);
    const target = await scope(token, AbortSignal.timeout(12000))(root.id, folder);
    if (!target.folder) throw new HttpError(404, '업로드할 OneDrive 폴더를 찾을 수 없습니다.');
    const saved = await graph.upload(token, target.id, nameOf(req.query.name), req.body, AbortSignal.timeout(60000));
    const immediatelySearchable = await rememberPersonalUpload(db, entry.id, entry.account_id, root.id, target.id, saved)
      .catch(() => {
        console.warn('OneDrive upload succeeded but immediate search metadata could not be saved');
        return false;
      });
    res.status(201).json({ ...publicItem(saved), immediatelySearchable });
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
