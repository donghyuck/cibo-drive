import express from 'express';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { HttpError, transaction, lockSpace } from './drive-db.js';
import {
  writeEntry,
  discardUncommittedObject,
  type StoredObject,
  sha256,
} from './drive-create.js';
import { changeEntry } from './entry-routes.js';
import { requireAi, checkAiChange } from './ai-folders.js';
import { track } from './ai-job-log.js';
import { saveWithRework } from './mcp-rework.js';
import { tree } from './drive-reads.js';

type Actor = { id: string; space_id: number; role: string };
function uuid(value: unknown) {
  const result = z.uuid().safeParse(value);
  if (!result.success) throw new HttpError(400, '작업 식별자를 확인하세요.');
  return result.data;
}
async function authorize(c: pg.PoolClient, u: Actor, admin = false) {
  const { rowCount } = await c.query(
    `SELECT FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
 WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'
 AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND NOT $3)) FOR SHARE OF a,m`,
    [u.id, u.space_id, admin],
  );
  if (!rowCount) throw new HttpError(403, '팀 권한을 확인하세요.');
}
const conflictSql = `SELECT t.acnt_idntfr AS id,t.doc_space_idntfr AS space_id,t.tkn_idntfr AS token_id,u.*
 FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
 JOIN doc_artcl a ON a.artcl_idntfr=u.repl_artcl_idntfr
 WHERE u.conflict_id=$1 AND u.expry_dt>now() AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3
 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND t.edit_aprv_yn AND t.original_read_yn
 AND a.doc_space_idntfr=$3 AND a.del_grp_idntfr IS NULL AND a.cn_ver_no=(u.conflict->>'revision')::int
 AND ai_allowed($3,a.artcl_idntfr,'update')`;

export function aiJobs(settings: Settings) {
  const { db } = settings;
  const r = express.Router();
  r.get('/folder/:id', async (req, res) => {
    const u = res.locals.user as Actor;
    const folder = uuid(req.params.id);
    const { rows } = await db.query(
      tree +
        `, scope AS (SELECT artcl_idntfr FROM tree WHERE $2=ANY(ids)),
    jobs AS (SELECT j.id FROM ai_job j WHERE j.space_id=$1 AND EXISTS(
      SELECT FROM ai_event e WHERE e.job_id=j.id AND (e.file_id IN (SELECT * FROM scope)
       OR e.before_state->>'parent'=$2::text OR e.after_state->>'parent'=$2::text))
      ORDER BY j.created_at DESC LIMIT 20)
    SELECT j.id,j.title,j.client_name AS client,j.created_at AS at,a.user_eml_addr AS author,
      (j.actor=$3 OR $4) AS "canRestore",json_agg(json_build_object('id',e.id,'action',e.action,'fileId',e.file_id,
        'before',e.before_state,'after',e.after_state,'restored',e.restored_at,'svnRevision',e.svn_revision) ORDER BY e.created_at DESC) AS changes
    FROM jobs JOIN ai_job j USING(id) JOIN user_acnt a ON a.acnt_idntfr=j.actor JOIN ai_event e ON e.job_id=j.id
    GROUP BY j.id,a.user_eml_addr ORDER BY j.created_at DESC`,
      [u.space_id, folder, u.id, u.role === 'admin'],
    );
    const holds = (
      await db.query(
        tree +
          ` SELECT u.conflict_id AS id,u.artcl_nm AS name FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
    JOIN tree a ON a.artcl_idntfr=u.repl_artcl_idntfr WHERE t.acnt_idntfr=$3 AND t.doc_space_idntfr=$1 AND $2=ANY(a.ids)
    AND u.conflict_id IS NOT NULL AND u.expry_dt>now() AND t.expry_dt>now() AND a.cn_ver_no=(u.conflict->>'revision')::int`,
        [u.space_id, folder, u.id],
      )
    ).rows;
    const { history_count: keep } = (
      await db.query(
        'SELECT history_count FROM doc_space WHERE doc_space_idntfr=$1',
        [u.space_id],
      )
    ).rows[0];
    res.json({ jobs: rows, holds, keep, admin: u.role === 'admin' });
  });
  r.post('/retention', async (req, res) => {
    const u = res.locals.user;
    const count = z.number().int().min(1).max(50).safeParse(req.body?.keep);
    if (!count.success) throw new HttpError(400, '보관 개수는 1~50개입니다.');
    await transaction(db, async (c) => {
      await authorize(c, u, true);
      await c.query(
        'UPDATE doc_space SET history_count=$2 WHERE doc_space_idntfr=$1',
        [u.space_id, count.data],
      );
    });
    res.sendStatus(204);
  });
  r.get('/conflict/:id', async (req, res) => {
    const u = res.locals.user;
    const row = await transaction(db, async (c) => {
      await authorize(c, u);
      return (
        await c.query(conflictSql, [uuid(req.params.id), u.id, u.space_id])
      ).rows[0];
    });
    if (!row)
      throw new HttpError(409, '만료되었거나 원본 또는 권한이 변경됐습니다.');
    res.json({
      name: row.artcl_nm,
      revision: row.conflict.revision,
      items: row.conflict.previews,
      count: row.conflict.count,
      expires: row.expry_dt,
    });
  });
  r.post('/conflict/:id', async (req, res) => {
    const u = res.locals.user;
    const args = [uuid(req.params.id), u.id, u.space_id];
    const row = (await db.query(conflictSql, args)).rows[0];
    if (!row)
      throw new HttpError(409, '만료되었거나 원본 또는 권한이 변경됐습니다.');
    const parsed = z
      .object({
        revision: z.number().int(),
        choices: z.record(z.string(), z.enum(['team', 'draft'])),
        confirmed: z.literal(true),
      })
      .safeParse(req.body);
    const items = row.conflict.previews;
    if (
      !parsed.success ||
      parsed.data.revision !== row.conflict.revision ||
      items.length !== row.conflict.count ||
      items.some(
        (x: { key: string; simple: boolean }) =>
          !Object.hasOwn(parsed.data.choices, x.key) ||
          (!x.simple && parsed.data.choices[x.key] !== 'team'),
      ) ||
      sha256(row.conflict_bytes) !== row.file_sha256
    )
      throw new HttpError(409, '현재 버전과 모든 충돌 항목을 확인하세요.');
    const out = await saveWithRework(
      settings,
      row,
      row.req_sha256,
      row.conflict_bytes,
      async (c) => {
        await authorize(c, u);
        if (
          !(
            await c.query(conflictSql + ' FOR UPDATE OF u FOR SHARE OF t', args)
          ).rowCount
        )
          throw new HttpError(409, '검토가 완료되었거나 대상이 변경됐습니다.');
        await track(c, row, row.job_id);
      },
      parsed.data,
    );
    res.status(out.status).json(out.body);
  });
  r.post('/:id/restore', async (req, res) => {
    const job = uuid(req.params.id),
      u = res.locals.user as Actor;
    const input = z
      .object({
        events: z.array(z.uuid()).min(1).max(200),
        confirmed: z.literal(true),
      })
      .safeParse(req.body);
    if (!input.success) throw new HttpError(400, '복원할 항목을 확인하세요.');
    const events = await transaction(db, async (c) => {
      await lockSpace(c, u.space_id);
      await authorize(c, u);
      const { rowCount } = await c.query(
        `UPDATE ai_job SET closed_at=coalesce(closed_at,now()) WHERE id=$1 AND space_id=$2 AND (actor=$3 OR $4)`,
        [job, u.space_id, u.id, u.role === 'admin'],
      );
      if (!rowCount)
        throw new HttpError(403, '작업자 또는 팀 관리자만 복원할 수 있습니다.');
      return (
        await c.query(
          'SELECT id,file_id FROM ai_event WHERE job_id=$1 AND id=ANY($2::uuid[]) AND restored_at IS NULL ORDER BY created_at DESC',
          [job, input.data.events],
        )
      ).rows;
    });
    const results = [];
    // An earlier write in the same job should not conflict with a version
    // created by our own undo. Rewind one continuous chain per file atomically.
    const groups = new Map<string, string[]>();
    for (const event of events) {
      const ids = groups.get(event.file_id) ?? [];
      ids.push(event.id);
      groups.set(event.file_id, ids);
    }
    for (const [fileId, ids] of groups) {
      let staged: StoredObject | undefined;
      try {
        await transaction(db, async (c) => {
          await lockSpace(c, u.space_id);
          await authorize(c, u);
          const { rows: chain } = await c.query(
            `SELECT * FROM ai_event WHERE job_id=$1 AND file_id=$2
            AND restored_at IS NULL ORDER BY created_at DESC LIMIT $3 FOR UPDATE`,
            [job, fileId, ids.length],
          );
          if (
            chain.length !== ids.length ||
            chain.some(
              (e, i) =>
                e.id !== ids[i] ||
                (i > 0 &&
                  !isDeepStrictEqual(
                    {
                      ...chain[i - 1].before_state,
                      folder: e.after_state.folder,
                    },
                    e.after_state,
                  )),
            )
          )
            throw new HttpError(
              409,
              '작업 사이에 다른 변경이 있거나 더 최근 작업부터 복원해야 합니다.',
            );
          const {
            rows: [file],
          } = await c.query(
            `SELECT up_artcl_idntfr AS parent,artcl_nm AS name,cn_ver_no AS revision,del_grp_idntfr AS trash,
            file_sha256 AS sha256,s3_objt_key IS NULL AS folder FROM doc_artcl
            WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 FOR UPDATE`,
            [fileId, u.space_id],
          );
          if (!file || !isDeepStrictEqual(file, chain[0].after_state))
            throw new HttpError(409, '작업 이후 변경된 항목입니다.');
          const first = chain.at(-1)!;
          if (
            file.folder &&
            (
              await c.query(
                'SELECT FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL LIMIT 1',
                [fileId],
              )
            ).rowCount
          )
            throw new HttpError(
              409,
              '내용이 있는 폴더는 하위 항목을 먼저 확인하세요.',
            );
          if (first.action === 'create') {
            // Undo creation by trashing the last saved version, never by
            // replacing it first. A missing delete grant leaves all bytes intact.
            if (!file.trash) {
              await checkAiChange(c, u.space_id, fileId, 'trash');
              await changeEntry(c, u, fileId, 'trash', {
                expectedParent: file.parent,
              });
            }
          } else {
            let parent = file.parent,
              name = file.name;
            const restoreContent = chain.some((e) => e.action === 'update');
            for (const e of chain) {
              if (e.action === 'update') continue;
              const inverse =
                e.action === 'restore'
                  ? 'trash'
                  : e.action === 'trash'
                    ? 'restore'
                    : e.action;
              await checkAiChange(
                c,
                u.space_id,
                fileId,
                inverse,
                e.before_state.parent,
              );
              await changeEntry(c, u, fileId, inverse, {
                expectedParent: parent,
                name: e.before_state.name,
                parent: e.before_state.parent,
              });
              parent = e.before_state.parent;
              name = e.before_state.name;
            }
            if (restoreContent) {
              if (first.before_state.trash)
                throw new HttpError(
                  409,
                  '휴지통 복원과 내용 변경을 개별 검토하세요.',
                );
              await requireAi(c, u.space_id, fileId, 'update');
              await writeEntry(
                c,
                settings,
                u,
                parent,
                name,
                null,
                (storageId, key) => {
                  staged = { storageId, key };
                },
                {
                  id: fileId,
                  revision: file.revision,
                  sourceRevision: first.before_state.revision,
                },
              );
            }
          }
          await c.query(
            'UPDATE ai_event SET restored_at=now(),restored_by=$2 WHERE id=ANY($1::uuid[])',
            [ids, u.id],
          );
        });
        for (const id of ids) results.push({ id, restored: true });
      } catch (err) {
        if (staged) await discardUncommittedObject(settings, staged);
        for (const id of ids)
          results.push({
            id,
            restored: false,
            reason:
              err instanceof HttpError ? err.message : '복원할 수 없습니다.',
          });
      }
    }
    res.json({ results });
  });
  return r;
}
