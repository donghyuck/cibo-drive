import express from 'express';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { createEntry, fileName, maxFileSize, sha256 } from './drive-create.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { folder } from './drive-reads.js';

const writable = (
  ticket = false,
) => ` FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
 JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr)
 ${ticket ? 'JOIN mcp_upld_req u ON u.tkn_idntfr=t.tkn_idntfr' : ''}
 WHERE t.wrt_aprv_yn AND t.pkce_challenge IS NULL AND t.expry_dt>now()
 AND a.acnt_stts_cd='active' AND a.role_cd IN ('admin','editor')`;
async function writer(db: pg.PoolClient | pg.Pool, hash: string, lock = false) {
  const {
    rows: [user],
  } = await db.query(
    'SELECT t.acnt_idntfr AS id,t.doc_space_idntfr AS space_id,t.tkn_idntfr AS token_id' +
      writable() +
      ' AND t.tkn_sha256=$1' +
      (lock ? ' FOR SHARE OF t,a,m' : ''),
    [hash],
  );
  if (!user) throw new HttpError(403, '현재 연결에 쓰기 권한이 없습니다.');
  return user;
}
export async function createMcpFolder(
  settings: Settings,
  hash: string,
  parentId: string | undefined,
  rawName: string,
) {
  const user = await writer(settings.db, hash);
  const parent = await folder(settings.db, parentId, user.space_id);
  return createEntry(
    settings,
    user,
    parent.id,
    nameOf(rawName),
    null,
    async (c) => {
      await writer(c, hash, true);
    },
  );
}
export async function prepareUpload(
  settings: Settings,
  hash: string,
  input: { parentId?: string; name: string; size: number; sha256: string },
) {
  const name = fileName(input.name);
  const user = await writer(settings.db, hash);
  const parent = await folder(settings.db, input.parentId, user.space_id);
  const ticket = randomBytes(32).toString('base64url');
  await transaction(settings.db, async (c) => {
    await c.query(
      'SELECT tkn_idntfr FROM mcp_acs_tkn WHERE tkn_idntfr=$1 FOR UPDATE',
      [user.token_id],
    );
    await writer(c, hash, true);
    await c.query('DELETE FROM mcp_upld_req WHERE expry_dt<=now()');
    if (
      Number(
        (
          await c.query(
            'SELECT count(*) FROM mcp_upld_req WHERE tkn_idntfr=$1',
            [user.token_id],
          )
        ).rows[0].count,
      ) >= 32
    )
      throw new HttpError(429, '진행 중인 업로드를 마친 뒤 다시 요청하세요.');
    await c.query(
      'INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256) VALUES ($1,$2,$3,$4,$5,$6)',
      [
        sha256(ticket),
        user.token_id,
        parent.id,
        name,
        input.size,
        input.sha256,
      ],
    );
  });
  return {
    uploadUrl: settings.origin + '/api/mcp-uploads',
    method: 'PUT',
    contentType: 'application/octet-stream',
    uploadToken: ticket,
    expiresInSeconds: 600,
  };
}
export function uploadEndpoint(settings: Settings) {
  const r = express.Router();
  r.put(
    '/',
    async (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (req.headers.origin && req.headers.origin !== settings.origin)
        return res.sendStatus(403);
      const ticket = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        req.headers.authorization ?? '',
      );
      if (!ticket) return res.sendStatus(401);
      const digest = sha256(ticket[1]);
      const query =
        'SELECT t.acnt_idntfr AS id,t.doc_space_idntfr AS space_id,u.up_artcl_idntfr,u.artcl_nm,u.file_sz,u.file_sha256' +
        writable(true) +
        ' AND u.req_sha256=$1 AND u.expry_dt>now()';
      const item = (await settings.db.query(query, [digest])).rows[0];
      if (!item) return res.sendStatus(403);
      res.locals.item = item;
      res.locals.authorize = async (c: pg.PoolClient) => {
        if (
          !(await c.query(query + ' FOR SHARE OF t,a,m,u', [digest])).rowCount
        )
          throw new HttpError(403, '업로드 승인이 만료되었거나 회수됐습니다.');
      };
      next();
    },
    express.raw({ type: 'application/octet-stream', limit: maxFileSize }),
    async (req, res) => {
      const item = res.locals.item;
      const bytes = req.body;
      if (
        !Buffer.isBuffer(bytes) ||
        bytes.length !== item.file_sz ||
        sha256(bytes) !== item.file_sha256
      )
        throw new HttpError(400, '원본 크기 또는 SHA-256이 일치하지 않습니다.');
      res
        .status(200)
        .json(
          await createEntry(
            settings,
            item,
            item.up_artcl_idntfr,
            item.artcl_nm,
            bytes,
            res.locals.authorize,
          ),
        );
    },
  );
  return r;
}
