import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, transaction, nameOf } from './drive-db.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';
import { myboxClient, missing, resource } from './mybox-client.js';
import { attachLabelIds } from './drive-labels.js';
import { requireMasterKey } from './storage-admin.js';
import {authError,authStatus,type PersonalAuth} from './personal-auth.js';

type Actor = { id: string; space_id: number | null };
type Root = { id: string; name: string };
type Grant = {
  readOriginal?: boolean;
  root: string;
  space: number | null;
  create: boolean;
};
type Row = PersonalAuth & {
  id: string;
  sealed_token: string;
  root_id: string | null;
  root_name: string;
  additional_roots: Root[];
  mybox_grants: Grant[];
  mybox_revision: number;
};
const roots = (d: Row) =>
  d.root_id
    ? [{ id: d.root_id, name: d.root_name }, ...d.additional_roots]
    : [];
const context = (owner: string, id: string) =>
  JSON.stringify(['personal-drive', 'mybox', owner, id]);
const bad = () => new HttpError(400, 'MYBOX 요청 항목을 확인하세요.');
const stale = () =>
  new HttpError(409, '연결 설정이 변경되었습니다. 다시 열어 주세요.');
function cursor(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > 2048) throw bad();
  return value;
}
const scope = z.object({ drive: z.uuid(), root: z.string().min(1).max(512) });
export const browseBox = scope.extend({
  folder: z.string().optional(),
  query: z.string().trim().min(1).max(150).optional(),
  cursor: z.string().max(2048).optional(),
});
export const readBox = scope.extend({
  item: z.string(),
  encoding: z.enum(['text', 'base64']),
});
export const createBox = scope.extend({
  parent: z.string(),
  name: z.string().max(200),
  encoding: z.enum(['text', 'base64']),
  content: z
    .string()
    .min(1)
    .max(20000)
    .refine((s) => Buffer.byteLength(s) <= 20000),
});
export function mybox(settings: Settings) {
  const { db } = settings,
    env = settings.serverEnv ?? process.env;
  const enabled =
    env.CIBO_STORAGE_BINDING_MODE !== 'recovery' &&
    /^[0-9a-f]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  const router = express.Router();
  const actor = (res: express.Response) => res.locals.user as Actor;
  const client = (token: string) =>
    myboxClient(token, settings.personalDriveFetch);
  const select =
    "SELECT p.* FROM personal_drive_connection p JOIN user_acnt u ON u.acnt_idntfr=p.account_id WHERE p.provider='mybox' AND p.account_id=$1 AND u.acnt_stts_cd='active'";
  function present(row: Row, u: Actor) {
    return {
      id: row.id,
      provider: 'mybox',
      configured: !!row.root_id,
      rootName: row.root_name,
      roots: roots(row),
      revision: row.mybox_revision,
      auth:authStatus(row),
      grants: row.mybox_grants
        .filter((g) => g.space === u.space_id)
        .map(({ root, create, readOriginal }) => ({
          root,
          create,
          readOriginal: readOriginal === true,
        })),
    };
  }
  async function session(u: Actor, id: string) {
    if (!enabled || !z.uuid().safeParse(id).success) throw missing();
    async function read() {
      const row = (await db.query<Row>(select + ' AND p.id=$2', [u.id, id]))
        .rows[0];
      if (!row) throw missing();
      return row;
    }
    const row = await read();
    const token = z
      .string()
      .parse(openSecret(env, context(u.id, id), row.sealed_token));
    const fresh = () => myboxClient(token, settings.personalDriveFetch, id);
    async function check() {
      if ((await read()).mybox_revision !== row.mybox_revision) throw stale();
    }
    function root(
      value: unknown,
      access: 'web' | 'list' | 'original' | 'create' = 'web',
    ) {
      const key = resource(value);
      if (!roots(row).some((r) => r.id === key)) throw missing();
      if (
        access !== 'web' &&
        !row.mybox_grants.some(
          (g) =>
            g.root === key &&
            g.space === u.space_id &&
            (access === 'list' ||
              (access === 'create'
                ? g.create === true
                : g.readOriginal === true)),
        )
      )
        throw missing();
      return key;
    }
    async function save(next: Root[], grants: Grant[]) {
      const result = await db.query<Row>(
        'UPDATE personal_drive_connection SET root_id=$3,root_name=$4,additional_roots=$5,mybox_grants=$6,mybox_revision=mybox_revision+1 WHERE id=$1 AND account_id=$2 AND mybox_revision=$7 RETURNING *',
        [
          id,
          u.id,
          next[0]?.id ?? null,
          next[0]?.name ?? null,
          JSON.stringify(next.slice(1)),
          JSON.stringify(grants),
          row.mybox_revision,
        ],
      );
      if (!result.rowCount) throw stale();
      return present(result.rows[0], u);
    }
    return { row, remote: fresh(), fresh, root, save, check };
  }
  function expiry(value:unknown) {
    if(value===undefined||value===null||value==='')return null;
    const parsed=z.iso.datetime({offset:true}).safeParse(value);
    if(!parsed.success)throw bad();
    return new Date(parsed.data);
  }
  async function checkAuth(u:Actor) {
    const rows=(await db.query<Row>(select+' AND NOT p.reauth_required',[u.id])).rows;
    await Promise.all(rows.map(async row=>{
      const claimed=await db.query("UPDATE personal_drive_connection SET auth_checked_at=now() WHERE id=$1 AND account_id=$2 AND credential_revision=$3 AND (auth_checked_at IS NULL OR auth_checked_at<now()-interval '1 hour') RETURNING id",[row.id,u.id,row.credential_revision]);
      if(!claimed.rowCount)return;
      try{await client(z.string().parse(openSecret(env,context(u.id,row.id),row.sealed_token))).verify();}
      catch(error){if(authError(error))await db.query('UPDATE personal_drive_connection SET reauth_required=true WHERE id=$1 AND credential_revision=$2',[row.id,row.credential_revision]);}
    }));
  }
  router.post('/:id/expiry',async(req,res)=>{
    const u=actor(res),id=z.uuid().safeParse(req.params.id);
    if(!enabled||!id.success)throw missing();
    const until=expiry(req.body?.expiresAt);
    if(!Number.isInteger(req.body?.revision))throw bad();
    const {rows:[row]}=await db.query<Row>("UPDATE personal_drive_connection SET credential_expires_at=$3 WHERE id=$1 AND account_id=$2 AND provider='mybox' AND mybox_revision=$4 RETURNING *",[id.data,u.id,until,req.body.revision]);
    if(!row)throw missing();
    res.json(present(row,u));
  });
  router.post('/', async (req, res) => {
    const u = actor(res);
    requireMasterKey(env);
    if (!enabled) throw missing();
    const token = z
      .string()
      .trim()
      .regex(/^[!-~]{8,4096}$/)
      .safeParse(req.body?.token);
    if (!token.success) throw bad();
    const remote=client(token.data);
    await remote.verify();
    const until=expiry(req.body?.expiresAt);
    if(until&&until.getTime()<=Date.now())throw bad();
    const renew=req.body?.renew;
    if(renew!==undefined){
      if(req.body?.replace!==undefined||!z.uuid().safeParse(renew).success||!Number.isInteger(req.body.revision)||req.body?.confirmLinkedFolders!==true)throw bad();
      const row=await transaction(db,async tx=>{
        const active=await tx.query("SELECT 1 FROM user_acnt WHERE acnt_idntfr=$1 AND acnt_stts_cd='active' FOR SHARE",[u.id]);
        if(!active.rowCount)throw missing();
        const {rows:[prior]}=await tx.query<Row>(select+' AND p.id=$2 FOR UPDATE OF p',[u.id,renew]);
        if(!prior||prior.mybox_revision!==req.body.revision)throw stale();
        if(!roots(prior).length)throw new HttpError(409,'기존 연결 계정을 확인할 수 없습니다.');
        // MYBOX does not expose shared-in folders through this API. Verify every exact linked resource ID before preserving the settings.
        for(const root of roots(prior))if(!(await remote.get(root.id)).folder)throw missing();
        const {rows:[updated]}=await tx.query<Row>("UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=$3,credential_revision=credential_revision+1,reauth_required=false,auth_checked_at=now(),mybox_revision=mybox_revision+1 WHERE id=$1 RETURNING *",[prior.id,sealSecret(env,context(u.id,prior.id),token.data),until]);
        return updated;
      });
      return res.json(present(row,u));
    }
    const replace = req.body?.replace;
    if (replace !== undefined && !z.uuid().safeParse(replace).success)
      throw bad();
    const id = randomUUID();
    const row = await transaction(db, async (tx) => {
      const active = await tx.query(
        "SELECT 1 FROM user_acnt WHERE acnt_idntfr=$1 AND acnt_stts_cd='active' FOR UPDATE",
        [u.id],
      );
      if (!active.rowCount) throw missing();
      if (replace) {
        if (!Number.isInteger(req.body.revision)) throw bad();
        const removed = await tx.query(
          "DELETE FROM personal_drive_connection WHERE account_id=$1 AND id=$2 AND provider='mybox' AND mybox_revision=$3",
          [u.id, replace, req.body.revision],
        );
        if (!removed.rowCount) throw stale();
      }
      if (
        (
          await tx.query(
            'SELECT id FROM personal_drive_connection WHERE account_id=$1',
            [u.id],
          )
        ).rows.length >= 8
      )
        throw new HttpError(409, '개인 저장소 연결 한도를 초과했습니다.');
      return (
        await tx.query<Row>(
          "INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,credential_expires_at,auth_checked_at) VALUES($1,$2,'mybox',$3,$4,now()) RETURNING *",
          [id, u.id, sealSecret(env, context(u.id, id), token.data),until],
        )
      ).rows[0];
    });
    res.status(201).json(present(row, u));
  });
  router.post('/:id/access', async (req, res) => {
    const u = actor(res),
      s = await session(u, req.params.id);
    const input = z
      .object({
        root: z.string(),
        read: z.boolean(),
        readOriginal: z.boolean().default(false),
        create: z.boolean(),
        revision: z.number().int(),
      })
      .strict()
      .safeParse(req.body);
    if (!input.success || u.space_id === undefined) throw bad();
    const v = input.data,
      key = s.root(v.root);
    if (v.revision !== s.row.mybox_revision) throw stale();
    const grants = s.row.mybox_grants.filter(
      (g) => g.space !== u.space_id || g.root !== key,
    );
    if (v.read)
      grants.push({
        space: u.space_id,
        root: key,
        create: v.create,
        readOriginal: v.readOriginal,
      });
    res.json(await s.save(roots(s.row), grants));
  });
  router.post('/:id/root', async (req, res) => {
    const s = await session(actor(res), req.params.id),
      rows = roots(s.row);
    const old =
      req.body?.replace === undefined ? undefined : s.root(req.body.replace);
    const folder = await s.remote.get(resource(req.body?.folder));
    if (!folder.folder || rows.some((r) => r.id === folder.id)) throw bad();
    const next = { id: folder.id, name: folder.name };
    if (old) rows[rows.findIndex((r) => r.id === old)] = next;
    else rows.push(next);
    if (rows.length > 8)
      throw new HttpError(409, '폴더는 최대 8개까지 연결할 수 있습니다.');
    res.json(
      await s.save(
        rows,
        s.row.mybox_grants.filter((g) => g.root !== old),
      ),
    );
  });
  router.delete('/:id/root', async (req, res) => {
    const s = await session(actor(res), req.params.id),
      key = s.root(req.query.root);
    res.json(
      await s.save(
        roots(s.row).filter((r) => r.id !== key),
        s.row.mybox_grants.filter((g) => g.root !== key),
      ),
    );
  });
  router.get('/:id/folder', async (req, res) => {
    const u = actor(res),
      s = await session(u, req.params.id),
      picker = req.query.select === '1';
    const root = picker ? undefined : s.root(req.query.root);
    const folder =
      req.query.folder === undefined ? root : resource(req.query.folder);
    const current = folder
      ? root
        ? (await s.remote.trail(root, folder)).at(-1)!
        : await s.remote.get(folder)
      : { id: '', name: 'MYBOX', folder: true, parentId: null };
    if (!current.folder) throw missing();
    const data = await s.remote.children(folder, cursor(req.query.cursor));
    if (picker) data.entries = data.entries.filter((e) => e.folder);
    else await attachLabelIds(db, u.space_id, data.entries, s.row.id);
    await s.check();
    res.json({
      ...data,
      entries:root?data.entries.map(file=>editable(s.row,root,file)):data.entries,
      current,
      parentId: folder === root ? null : current.parentId,
      svnBlocked: true,
    });
  });
  router.get('/:id/search', async (req, res) => {
    const s = await session(actor(res), req.params.id);
    const q = z.string().trim().min(1).max(150).safeParse(req.query.q);
    if (!q.success) throw bad();
    const data = await s.remote.search(
      s.root(req.query.root),
      q.data,
      cursor(req.query.cursor),
    );
    await s.check();
    res.json({ results: data.entries.map(file=>editable(s.row,s.root(req.query.root),file)), failures: [], cursor: data.cursor });
  });
  const fingerprint = (file: {
    name: string;
    size: number | null;
    modifiedAt: string | null;
    parentId: string;
  }) => JSON.stringify([file.name, file.size, file.modifiedAt, file.parentId]);
  type BoxItem=Awaited<ReturnType<ReturnType<typeof myboxClient>['get']>>;
  function version(row:Row,root:string,file:BoxItem){
    return '"'+createHash('sha256').update(JSON.stringify([row.id,row.mybox_revision,root,file.id,file.folder,fingerprint(file)])).digest('hex')+'"';
  }
  function editable(row:Row,root:string,file:BoxItem){
    if(roots(row).some(r=>r.id===file.id))return file;
    return {...file,trashVersion:version(row,root,file)};
  }
  async function change(req:express.Request,res:express.Response,mode:'file'|'folder'|'rename'|'replace'){
    const s=await session(actor(res),String(req.params.id));
    const root=s.root(req.query.root),item=resource(req.query.item);
    if(roots(s.row).some(r=>r.id===item))throw bad();
    const match=req.get('If-Match');
    async function current(){
      const file=(await s.fresh().trail(root,item)).at(-1)!;
      if(!match||match!==version(s.row,root,file))throw stale();
      if(mode!=='rename'&&file.folder!==(mode==='folder'))throw bad();
      await s.check();
      return file;
    }
    const file=await current();
    if(mode==='replace'){
      if(!Buffer.isBuffer(req.body)||!req.body.length||req.query.name!==file.name)throw bad();
      await s.remote.create(file.parentId,file.name,req.body,async()=>{await current();},true);
    }else if(mode==='rename'){
      const name=nameOf(req.body?.name);
      if(file.name!==name)await s.remote.rename(item,name);
    }else{
      if(file.folder){
        // A parent of another authorized root must never go to trash.
        for(const other of roots(s.row)){
          if(other.id===root)continue;
          let parent=other.id;
          for(let i=0;parent;i++){
            if(parent===item||i>=64)throw bad();
            const next=(await s.remote.get(parent)).parentId;
            if(next===parent||next===root||next==='0')break;
            parent=next;
          }
        }
        await current();
      }
      await s.remote.trash(item);
    }
    res.json({id:item});
  }
  router.delete('/:id/file',(req,res)=>change(req,res,'file'));
  router.delete('/:id/folder',(req,res)=>change(req,res,'folder'));
  router.post('/:id/file-change',(req,res)=>change(req,res,'rename'));
  router.post('/:id/replace',express.raw({type:'application/octet-stream',limit:'16mb'}),(req,res)=>change(req,res,'replace'));
  async function pin(
    u: Actor,
    v: { drive: string; root: string } & (
      { item: string } | { parent: string; name: string }
    ),
  ) {
    const s = await session(u, v.drive),
      write = 'parent' in v;
    const root = s.root(v.root, write ? 'create' : 'original');
    const file = (
      await s.remote.trail(root, resource(write ? v.parent : v.item))
    ).at(-1)!;
    if (file.folder !== write) throw missing();
    if (write) nameOf(v.name);
    else if (file.size === null || file.size > 16 * 1024 ** 2)
      throw new HttpError(413, 'MYBOX 원본 전송은 16 MiB까지 지원합니다.');
    await s.check();
    return { version: s.row.mybox_revision, stamp: fingerprint(file) };
  }
  async function bytes(
    u: Actor,
    id: string,
    rootId: unknown,
    itemId: unknown,
    agent = false,
    ticket?: { version: number; stamp: string },
  ) {
    const s = await session(u, id),
      root = s.root(rootId, agent ? 'original' : 'web'),
      item = resource(itemId);
    const file = (await s.remote.trail(root, item)).at(-1)!;
    if (
      ticket &&
      (ticket.version !== s.row.mybox_revision ||
        ticket.stamp !== fingerprint(file))
    )
      throw stale();
    const data = await s.remote.download(
      file,
      agent && !ticket ? 64000 : undefined,
    );
    const after = (await s.fresh().trail(root, item)).at(-1)!;
    if (
      after.modifiedAt !== file.modifiedAt ||
      after.size !== file.size ||
      after.name !== file.name
    )
      throw stale();
    await s.check();
    return { data, file };
  }
  router.get(['/:id/download', '/:id/open', '/:id/preview'], async (req, res) => {
    const { file, data } = await bytes(
      actor(res),
      String(req.params.id),
      req.query.root,
      req.query.item,
    );
    const inline = req.path.endsWith('/preview') && file.preview;
    res
      .set({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition':
          (inline ? 'inline' : 'attachment') +
          "; filename*=UTF-8''" +
          encodeURIComponent(file.name),
        'Content-Type': inline ? file.mimeType : 'application/octet-stream',
      })
      .send(data);
  });
  async function create(
    u: Actor,
    id: string,
    rootId: unknown,
    parentId: unknown,
    name: unknown,
    body?: Buffer,
    authorize?: () => Promise<void>,
    version?: number,
  ) {
    const s = await session(u, id),
      root = s.root(rootId, authorize ? 'create' : 'web'),
      parent = resource(parentId);
    if (version !== undefined && version !== s.row.mybox_revision)
      throw stale();
    if (!(await s.remote.trail(root, parent)).at(-1)!.folder) throw missing();
    await s.remote.create(parent, nameOf(name), body, async () => {
      await s.fresh().trail(root, parent);
      await s.check();
      await authorize?.();
    });
    await s.check();
    return { created: true, name: nameOf(name), parent };
  }
  router.post(
    '/:id/upload',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw bad();
      res
        .status(201)
        .json(
          await create(
            actor(res),
            String(req.params.id),
            req.query.root,
            req.query.folder,
            req.query.name,
            req.body,
          ),
        );
    },
  );
  router.post('/:id/folders', async (req, res) => {
    res
      .status(201)
      .json(
        await create(
          actor(res),
          req.params.id,
          req.query.root,
          req.body?.parent,
          req.body?.name,
        ),
      );
  });
  async function labelTrail(
    account: string,
    drive: string,
    root: string,
    item: string,
    children?: string[],
  ) {
    const s = await session({ id: account, space_id: null }, drive);
    const ids = (await s.remote.trail(s.root(root), resource(item))).map(
      (e) => e.id,
    );
    if (children?.length) {
      const wanted = new Set(children);
      let next: string | undefined;
      for (let n = 0; n < 100; n++) {
        const page = await s.remote.children(item, next);
        for (const e of page.entries) wanted.delete(e.id);
        if (!wanted.size || !page.cursor) break;
        next = page.cursor;
      }
      if (wanted.size) throw missing();
    }
    await s.check();
    return ids;
  }
  async function list(u: Actor) {
    if (!enabled) return [];
    const rows = (await db.query<Row>(select, [u.id])).rows;
    const results = [];
    for (const row of rows) {
      const grants = present(row, u).grants;
      for (const g of grants) {
        const root = roots(row).find((r) => r.id === g.root);
        if (!root) continue;
        const labels = (
          await db.query(
            'SELECT l.name,l.aliases FROM personal_item_label a JOIN drive_label l ON l.id=a.label_id WHERE a.drive_id=$1 AND a.item_id=$2 AND l.space_id=$3',
            [row.id, root.id, u.space_id],
          )
        ).rows;
        results.push({
          drive: row.id,
          root: root.id,
          name: root.name,
          create: g.create,
          readOriginal: g.readOriginal,
          labels,
        });
      }
    }
    return results;
  }
  async function browse(u: Actor, v: z.infer<typeof browseBox>, web=false) {
    const s = await session(u, v.drive),
      root = s.root(v.root, web?'web':'list'),
      folder = v.folder ? resource(v.folder) : root;
    if (!(await s.remote.trail(root, folder)).at(-1)!.folder) throw missing();
    const data = v.query
      ? await s.remote.search(folder, v.query, v.cursor)
      : await s.remote.children(folder, v.cursor);
    // Include partial Hangul syllables (e.g. 수정보 → 수정본) only as suggestions.
    if (v.query && !v.cursor && !data.cursor && !data.entries.length) {
      const normalize = (name: string) =>
        name.normalize('NFD').toLowerCase().replace(/[\s*._-]/g, '');
      const terms = v.query.split(/[\s*._-]+/).map(normalize).filter(Boolean);
      if (terms.some(t => t.length >= 3)) {
        const page = await s.remote.children(folder);
        const entries = page.entries.filter(e => !e.folder &&
          terms.every(t => normalize(e.name).includes(t))).slice(0,20);
        if (entries.length) {
          await attachLabelIds(db, u.space_id, entries, v.drive);
          await s.check();
          return {entries, cursor:null, match:'suggestions_current_folder_first_page'};
        }
      }
    }
    await attachLabelIds(db, u.space_id, data.entries, v.drive);
    await s.check();
    return data;
  }
  async function read(u: Actor, v: z.infer<typeof readBox>) {
    const { file, data } = await bytes(u, v.drive, v.root, v.item, true);
    return {
      name: file.name,
      encoding: v.encoding,
      content: data.toString(v.encoding === 'text' ? 'utf8' : 'base64'),
    };
  }
  async function write(
    u: Actor,
    v: z.infer<typeof createBox>,
    authorize: () => Promise<void>,
  ) {
    if (v.encoding === 'base64' && !z.base64().safeParse(v.content).success)
      throw bad();
    return create(
      u,
      v.drive,
      v.root,
      v.parent,
      v.name,
      Buffer.from(v.content, v.encoding === 'text' ? 'utf8' : 'base64'),
      authorize,
    );
  }
  return {
    router,
    enabled,
    checkAuth,
    present,
    labelTrail,
    list,
    browse,
    read,
    write,
    pin,
    bytes,
    create,
  };
}
