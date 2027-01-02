import { core } from './rust-core.js';
import express from 'express';
import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
import { tokenAccess } from './evidence-search.js';
import { HttpError } from './drive-db.js';
import { mybox } from './mybox.js';
import type { Settings } from './drive.js';

const scope = { drive: z.uuid(), root: z.string().min(1).max(512) };
export const downloadTicket = z.object({
  ...scope,
  item: z.string().min(1).max(512),
});
export const uploadTicket = z.object({
  ...scope,
  parent: z.string().min(1).max(512),
  name: z.string().min(1).max(200),
  size: z
    .number()
    .int()
    .positive()
    .max(16 * 1024 ** 2),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Target = z.infer<typeof downloadTicket> | z.infer<typeof uploadTicket>;
type Owner = { id: string; space_id: number };
type Ticket = {
  owner: Owner;
  hash: string;
  target: Target;
  version: number;
  expires: number;
  stamp: string;
};
const maps = new WeakMap<Settings, Map<string, Ticket>>();
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const denied = () =>
  new HttpError(403, 'MYBOX 전송 권한이 없거나 요청이 만료되었습니다.');
export function transfers(settings: Settings) {
  const store = maps.get(settings) ?? new Map<string, Ticket>();
  maps.set(settings, store);
  const box = mybox(settings);
  async function authorize(owner: Owner, hash: string, write: boolean) {
    const row = (await settings.db.query(tokenAccess('$1'), [hash])).rows[0];
    if (core) {
      if (!row || !core.mybox(Number(row.status==='active'),Number(row.member===owner.id),
        Number(row.space===owner.space_id),Number(row.service_scopes===null),
        Number(!!row.service_scopes?.includes('storage:read')),Number(!!row.service_scopes?.includes('storage:write')),
        Number(!!row.writable),Number(write))) throw denied();
      return;
    }
    if (
      row?.status !== 'active' ||
      row.member !== owner.id ||
      row.space !== owner.space_id ||
      (row.service_scopes!==null && (!row.service_scopes.includes('storage:read') ||
        (write && !row.service_scopes.includes('storage:write')))) ||
      (write && !row.writable)
    )
      throw denied();
  }
  async function issue(owner: Owner, hash: string, target: Target) {
    const write = 'parent' in target;
    await authorize(owner, hash, write);
    const { version, stamp } = await box.pin(owner, target);
    for (const [key, value] of store)
      if (value.expires <= Date.now()) store.delete(key);
    if (
      store.size >= 500 ||
      [...store.values()].filter((t) => t.hash === hash).length >= 10
    )
      throw new HttpError(429, '대기 중인 MYBOX 전송 요청이 많습니다.');
    const token = randomBytes(32).toString('base64url');
    store.set(digest(token), {
      owner,
      hash,
      target,
      version,
      stamp,
      expires: Date.now() + 120000,
    });
    return {
      url: settings.origin + '/api/mybox-transfer',
      method: write ? 'PUT' : 'GET',
      transferToken: token,
      expiresInSeconds: 120,
    };
  }
  const router = express.Router();
  router.all('/', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (
      req.headers.origin !== undefined &&
      req.headers.origin !== settings.origin
    )
      throw denied();
    const key = digest(
      /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1] ?? '',
    );
    const t = store.get(key);
    if (!t || t.expires <= Date.now()) throw denied();
    const write = 'parent' in t.target;
    if (req.method !== (write ? 'PUT' : 'GET')) throw denied();
    store.delete(key);
    await authorize(t.owner, t.hash, write);
    res.locals.ticket = t;
    next();
  });
  router.get('/', async (_req, res) => {
    const t = res.locals.ticket as Ticket;
    if (!('item' in t.target)) throw denied();
    const { data, file } = await box.bytes(
      t.owner,
      t.target.drive,
      t.target.root,
      t.target.item,
      true,
      t,
    );
    await authorize(t.owner, t.hash, false);
    res
      .attachment(file.name)
      .type('application/octet-stream')
      .set('X-Content-Type-Options', 'nosniff')
      .send(data);
  });
  router.put(
    '/',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    async (req, res) => {
      const t = res.locals.ticket as Ticket,
        v = t.target;
      if (
        !('parent' in v) ||
        !Buffer.isBuffer(req.body) ||
        req.body.length !== v.size ||
        digest(req.body) !== v.sha256
      )
        throw new HttpError(400, '파일 크기와 SHA-256을 확인하세요.');
      res
        .status(201)
        .json(
          await box.create(
            t.owner,
            v.drive,
            v.root,
            v.parent,
            v.name,
            req.body,
            () => authorize(t.owner, t.hash, true),
            t.version,
          ),
        );
    },
  );
  return { router, issue };
}
