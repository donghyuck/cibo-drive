import { requireEntryRootPermission } from './root-access.js';
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type pg from 'pg';
import { z } from 'zod';
import { HttpError, transaction } from './drive-db.js';

type Original = (file: {
  storage_id: number;
  object_key: string;
  storage_name: string;
  name: string;
}) => Promise<Readable>;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const options = z.object({ expiresAt: z.iso.datetime(), allowDownload: z.boolean() }).strict();
const access = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  offset: z.number().int().min(0).max(8192).default(0),
});
const unavailable = '공유가 종료되었거나 유효하지 않은 링크입니다.';

export function teamShares(db: pg.Pool, original: Original) {
  const manage = express.Router();
  manage.use('/files/:file/shares', async (req, res, next) => {
    const user = res.locals.user;
    if (!['admin', 'editor'].includes(user.role))
      throw new HttpError(403, '편집 권한이 필요합니다.');
    if (req.method!=='GET'&&req.method!=='HEAD') await requireEntryRootPermission(db,user,String(req.params.file),'update');
    const result = await db.query(
      `
      SELECT a.artcl_idntfr FROM doc_artcl a JOIN object_storage o USING(storage_id)
      WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND o.owner_space_idntfr=$2
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL`,
      [req.params.file, user.space_id],
    );
    if (!result.rowCount) throw new HttpError(404, '파일을 찾을 수 없습니다.');
    next();
  });

  manage.post('/files/:file/shares', async (req, res) => {
    const input = options.safeParse(req.body);
    if (!input.success || Date.parse(input.data.expiresAt) <= Date.now())
      throw new HttpError(400, '만료일을 현재보다 늦게 지정하세요.');
    const { id, space_id } = res.locals.user;
    const token = randomBytes(32).toString('base64url');
    const result = await db.query(
      `
      INSERT INTO team_file_share(file_id,space_id,creator_id,revision,token_hash,expires_at,allow_download)
      SELECT a.artcl_idntfr,a.doc_space_idntfr,m.acnt_idntfr,a.cn_ver_no,$4,$5,$6
      FROM doc_artcl a JOIN object_storage o USING(storage_id)
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=a.doc_space_idntfr
      JOIN user_acnt u ON u.acnt_idntfr=m.acnt_idntfr
      WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND o.owner_space_idntfr=$2
        AND m.acnt_idntfr=$3 AND m.team_role_cd IN ('admin','editor') AND u.acnt_stts_cd='active'
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND $5::timestamptz>now()
      FOR SHARE OF a,m,u RETURNING id`,
      [
        req.params.file,
        space_id,
        id,
        digest(token),
        input.data.expiresAt,
        input.data.allowDownload,
      ],
    );
    if (!result.rowCount) throw new HttpError(403, '파일과 접근 권한을 확인하세요.');
    res.status(201).json({ id: result.rows[0].id, path: '/shared.html#' + token });
  });

  manage.get('/files/:file/shares', async (req, res) => {
    const user = res.locals.user;
    const { rows } = await db.query(
      `
      SELECT s.id,s.created_at AS "createdAt",s.expires_at AS "expiresAt",s.allow_download AS "allowDownload",
        u.user_eml_addr AS creator,
        CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked' WHEN s.expires_at<=now() THEN 'expired' ELSE 'active' END AS status,
        ARRAY(SELECT json_build_object('at',h.accessed_at,'action',h.action,'allowed',h.allowed)
          FROM team_file_share_access h WHERE h.share_id=s.id ORDER BY h.id DESC LIMIT 50) AS history
      FROM team_file_share s JOIN user_acnt u ON u.acnt_idntfr=s.creator_id
      WHERE s.file_id=$1 AND s.space_id=$2 AND (s.creator_id=$3 OR $4)
      ORDER BY s.created_at DESC`,
      [req.params.file, user.space_id, user.id, user.role === 'admin'],
    );
    res.json(rows);
  });

  manage.delete('/files/:file/shares/:id', async (req, res) => {
    const user = res.locals.user;
    const result = await db.query(
      `
      UPDATE team_file_share SET revoked_at=coalesce(revoked_at,now())
      WHERE id=$1 AND file_id=$2 AND space_id=$3 AND (creator_id=$4 OR $5)`,
      [req.params.id, req.params.file, user.space_id, user.id, user.role === 'admin'],
    );
    if (!result.rowCount) throw new HttpError(404, '공유 링크를 찾을 수 없습니다.');
    res.sendStatus(204);
  });

  const guest = express.Router();
  guest.post(
    ['/view', '/download'],
    express.urlencoded({ extended: false, limit: '1kb' }),
    async (req, res) => {
      const download = req.path === '/download';
      const input = access.safeParse(req.body);
      if (!input.success) throw new HttpError(404, unavailable);
      const { token, offset } = input.data;
      // Check the exact file revision and issuer on every request, including later pages.
      const file = await transaction(db, async (client) => {
        const {
          rows: [row],
        } = await client.query(
          `
        SELECT s.id,s.allow_download,s.expires_at,a.artcl_nm AS name,a.storage_id,a.s3_objt_key AS object_key,
          s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND a.cn_ver_no=s.revision
            AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND o.owner_space_idntfr=s.space_id
            AND u.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor')
            AND drive_root_allowed(s.creator_id,s.space_id,a.storage_id,'read') AS valid,
          CASE WHEN NOT $2 AND t.prcs_stts_cd='ready' THEN
            ARRAY(SELECT CASE WHEN lower(a.artcl_nm) LIKE '%.pptx'
              THEN '슬라이드 ' || (t.src_sctn_list->i->>'start') || chr(10) ELSE '' END ||
              (t.src_sctn_list->i->>'text') FROM generate_series($3::int,
              least($3::int+19,jsonb_array_length(t.src_sctn_list)-1)) i ORDER BY i) END AS parts,
          jsonb_array_length(t.src_sctn_list) AS total, t.prcs_stts_cd AS extraction
        FROM team_file_share s JOIN doc_artcl a ON a.artcl_idntfr=s.file_id AND a.doc_space_idntfr=s.space_id
        JOIN object_storage o ON o.storage_id=a.storage_id JOIN user_acnt u ON u.acnt_idntfr=s.creator_id
        LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=s.creator_id AND m.doc_space_idntfr=s.space_id
        LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=s.file_id AND NOT $2
        WHERE s.token_hash=$1 FOR SHARE OF s`,
          [digest(token), download, offset],
        );
        if (!row) return null;
        const allowed = Boolean(row.valid && (!download || row.allow_download));
        await client.query(
          'INSERT INTO team_file_share_access(share_id,action,allowed) VALUES ($1,$2,$3)',
          [row.id, download ? 'download' : 'view', allowed],
        );
        return allowed ? row : null;
      });
      if (!file) {
        if (download)
          return res
            .status(403)
            .type('text/plain')
            .send('다운로드 권한이 없거나 공유가 종료되었습니다.');
        throw new HttpError(404, unavailable);
      }
      if (download) {
        const stream = await original({ ...file, storage_name: '공유 파일' });
        res
          .attachment(file.name)
          .type('application/octet-stream')
          .set('X-Content-Type-Options', 'nosniff');
        await pipeline(stream, res);
        return;
      }
      res.json({
        name: file.name,
        expiresAt: file.expires_at,
        allowDownload: file.allow_download,
        text: file.parts?.join('\n\n') ?? '',
        processing: file.extraction === 'processing',
        nextOffset: file.parts && offset + 20 < file.total ? offset + 20 : null,
      });
    },
  );
  return { manage, guest };
}
