import {uploadBody,uploadLimit,checkUploadSize} from './upload-policy.js';
import { changeEntry } from './entry-routes.js';
import { tree } from './drive-reads.js';
import express from 'express';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { createEntry, fileName, sha256 } from './drive-create.js';
import { HttpError, nameOf, transaction, lockSpace } from './drive-db.js';
import { requireStorageWrite } from './object-storage.js';
import { folder } from './drive-reads.js';

const writable = (
  ticket = false,
) => ` FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
 JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr)
 ${ticket ? 'JOIN mcp_upld_req u ON u.tkn_idntfr=t.tkn_idntfr' : ''}
 WHERE t.wrt_aprv_yn AND t.pkce_challenge IS NULL AND t.expry_dt>now()
 AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor')`;
export async function writer(
  db: pg.PoolClient | pg.Pool,
  hash: string,
  lock = false,
  permission?: 'edit' | 'trash',
) {
  const {
    rows: [user],
  } = await db.query(
    'SELECT t.acnt_idntfr AS id,t.doc_space_idntfr AS space_id,t.tkn_idntfr AS token_id' +
      writable() +
      ' AND t.tkn_sha256=$1' +
      (permission === 'edit' ? ' AND t.edit_aprv_yn' : '') +
      (permission === 'trash' ? ' AND t.trash_aprv_yn' : '') +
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
export async function editEntry(
  settings: Settings,
  hash: string,
  id: string,
  action: 'rename' | 'move',
  input: {
    name?: string;
    parent?: string;
    expectedParent: string;
    expectedName?: string;
  },
) {
  return transaction(settings.db, async (client) => {
    const user = await writer(client, hash, true, 'edit');
    await lockSpace(client, user.space_id);
    await changeEntry(client, user, id, action, input);
    const {
      rows: [entry],
    } = await client.query(
      tree +
        ' SELECT artcl_idntfr AS id,path,up_artcl_idntfr AS "parentId" FROM tree WHERE artcl_idntfr=$2',
      [user.space_id, id],
    );
    return entry;
  });
}
export async function prepareUpload(
  settings: Settings,
  hash: string,
  input: { size: number; sha256: string } & (
    | { parentId?: string; name: string }
    | {
        fileId: string;
        revision: number;
        expectedName: string;
        expectedParent: string;
      }
  ),
) {
  const replacement = 'fileId' in input ? input : undefined;
  const user = await writer(settings.db, hash, false, replacement ? 'edit' : undefined);
  const ticket = randomBytes(32).toString('base64url');
  await transaction(settings.db, async (c) => {
    await c.query(
      'SELECT tkn_idntfr FROM mcp_acs_tkn WHERE tkn_idntfr=$1 FOR UPDATE',
      [user.token_id],
    );
    await writer(c, hash, true, replacement ? 'edit' : undefined);
    checkUploadSize(input.size, await uploadLimit(c,user.space_id));
    let parentId: string, name: string, storageId: number;
    if ('fileId' in input) {
      const {
        rows: [file],
      } = await c.query(
        tree +
          ' SELECT artcl_nm,up_artcl_idntfr,cn_ver_no,storage_id FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NOT NULL',
        [user.space_id, input.fileId],
      );
      if (!file) throw new HttpError(404, '교체할 파일을 찾을 수 없습니다.');
      if (
        file.artcl_nm !== input.expectedName ||
        file.up_artcl_idntfr !== input.expectedParent
      )
        throw new HttpError(409, '파일의 이름이나 위치가 바뀌었습니다.');
      if (file.cn_ver_no !== input.revision)
        throw new HttpError(409, '파일 버전이 바뀌었습니다.');
      name = file.artcl_nm;
      parentId = file.up_artcl_idntfr;
      storageId = file.storage_id;
    } else {
      name = fileName(input.name);
      const target = await folder(c, input.parentId, user.space_id, true);
      parentId = target.id;
      storageId = target.storage_id;
    }
    const generation = await requireStorageWrite(c, storageId, user.space_id);
    await c.query('DELETE FROM mcp_upld_req WHERE expry_dt<=now()');
    if (
      Number(
        (
          await c.query(
            `SELECT count(*) FROM mcp_upld_req u JOIN object_storage s USING(storage_id)
             WHERE u.tkn_idntfr=$1 AND NOT s.writes_paused AND u.write_generation=s.write_generation`,
            [user.token_id],
          )
        ).rows[0].count,
      ) >= 32
    )
      throw new HttpError(429, '진행 중인 업로드를 마친 뒤 다시 요청하세요.');
    await c.query(
      'INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256,repl_artcl_idntfr,prev_ver_no,storage_id,write_generation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [
        sha256(ticket),
        user.token_id,
        parentId,
        name,
        input.size,
        input.sha256,
        replacement?.fileId ?? null,
        replacement?.revision ?? null,
        storageId,
        generation,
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
        'SELECT t.acnt_idntfr AS id,t.doc_space_idntfr AS space_id,u.up_artcl_idntfr,u.artcl_nm,u.file_sz,u.file_sha256,u.repl_artcl_idntfr,u.prev_ver_no,u.storage_id,u.write_generation' +
        writable(true) +
        ' AND (u.repl_artcl_idntfr IS NULL OR t.edit_aprv_yn) AND u.req_sha256=$1 AND u.expry_dt>now()';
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
    uploadBody(settings.db),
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
            item.repl_artcl_idntfr
              ? { id: item.repl_artcl_idntfr, revision: item.prev_ver_no }
              : undefined,
            { storageId: item.storage_id, generation: item.write_generation },
          ),
        );
    },
  );
  return r;
}
