import { requireScopedEntryPermission } from './root-access.js';
import express from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { HttpError, lockSpace, transaction } from './drive-db.js';
import { tree } from './drive-reads.js';

type Op = 'create' | 'update' | 'delete';
export async function requireAi(
  c: pg.PoolClient,
  space: number,
  id: string,
  op: Op,
) {
  await requireScopedEntryPermission(c,id,op);
  const {
    rows: [row],
  } = await c.query('SELECT ai_allowed($1,$2,$3) AS ok', [space, id, op]);
  if (!row.ok)
    throw new HttpError(
      403,
      '이 위치에서는 AI 작업 권한이 없습니다. 팀 문서의 폴더 세부 정보를 확인하세요.',
    );
}

// Moving or removing a container must not bypass a restriction on a descendant.
export async function checkAiChange(
  c: pg.PoolClient,
  space: number,
  id: string,
  action: 'rename' | 'move' | 'trash' | 'restore',
  destination?: string,
) {
  const ops: Op[] =
    action === 'move'
      ? ['update', 'delete']
      : [
          action === 'trash'
            ? 'delete'
            : action === 'restore'
              ? 'create'
              : 'update',
        ];
  if (action === 'move') await requireAi(c, space, destination!, 'create');
  const {
    rows: [row],
  } = await c.query(
    `
    WITH RECURSIVE items AS (
      SELECT artcl_idntfr,up_artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$2 AND doc_space_idntfr=$1
      UNION ALL SELECT a.artcl_idntfr,a.up_artcl_idntfr FROM items i JOIN doc_artcl a ON a.up_artcl_idntfr=i.artcl_idntfr
        WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NOT DISTINCT FROM $3::uuid
    )
    SELECT bool_and(ai_allowed($1,i.artcl_idntfr,op) AND
      (i.artcl_idntfr<>$2 OR ai_allowed($1,i.up_artcl_idntfr,op))
      AND NOT EXISTS(SELECT FROM ai_folder_policy WHERE folder_id=i.artcl_idntfr AND mode='work')) AS ok
    FROM items i CROSS JOIN unnest($4::text[]) AS op`,
    [space, id, action === 'restore' ? id : null, ops],
  );
  if (!row.ok)
    throw new HttpError(403, '대상 또는 하위 폴더의 AI 작업 권한이 없습니다.');
}

const input = z
  .object({
    mode: z.enum(['inherit', 'work', 'limit', 'blocked']),
    create: z.boolean(),
    update: z.boolean(),
    delete: z.boolean(),
    chatgptOriginals: z.boolean().optional(),
    managerId: z.uuid().nullable(),
    version: z.uuid().nullable(),
  })
  .strict();

export function aiFolderRoutes(db: pg.Pool) {
  const router = express.Router();
  router.all('/:id', async (req, res) => {
    if (!['GET', 'POST'].includes(req.method)) return res.sendStatus(405);
    const folder = req.params.id;
    if (!z.uuid().safeParse(folder).success)
      throw new HttpError(400, '폴더 ID를 확인하세요.');
    const { id, space_id: space } = res.locals.user;
    const save = req.method === 'POST';
    const result = await transaction(db, async (c) => {
      if (save) await lockSpace(c, space);
      const {
        rows: [member],
      } = await c.query(
        `SELECT team_role_cd AS role FROM doc_space_acs_authrt m
        JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2
        AND a.acnt_stts_cd='active' FOR SHARE OF m,a`,
        [id, space],
      );
      if (!member) throw new HttpError(403, '팀 권한을 확인하세요.');
      const {
        rows: [item],
      } = await c.query(
        tree +
          ` SELECT ids,storage_id FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NULL`,
        [space, folder],
      );
      if (!item) throw new HttpError(404, '폴더를 찾을 수 없습니다.');
      const { rows: rules } = await c.query(
        'SELECT * FROM ai_folder_policy WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],folder_id)',
        [space, item.ids],
      );
      const own = rules.find((r) => r.folder_id === folder);
      const parents = rules.filter((r) => r.folder_id !== folder);
      const root = parents.filter((r) => r.mode === 'work').at(-1);
      const admin = member.role === 'admin';
      const blocked = parents.some((r) => r.mode === 'blocked');
      const delegated =
        member.role === 'editor' &&
        root?.manager_id === id &&
        (!own || own.delegated) &&
        !blocked;
      const {rows:[drive]}=await c.query(`SELECT drive_root_allowed($1,$2,$3,'create') AS create,
         drive_root_allowed($1,$2,$3,'update') AS update,drive_root_allowed($1,$2,$3,'delete') AS delete`,[id,space,item.storage_id]);
      const allowed = (op: Op) => drive[op] &&
        !blocked && parents.every((r) => r['allow_' + op]);
      if (!save) {
        const managers = admin
          ? (
              await c.query(
                `SELECT a.acnt_idntfr AS id,a.user_eml_addr AS email FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
          WHERE m.doc_space_idntfr=$1 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' ORDER BY email`,
                [space],
              )
            ).rows
          : [];
        return {
          admin,
          canManage: drive.update && (admin || delegated),
          managers,
          blocked,
          within: !!root,
          ceiling: {
            create: allowed('create'),
            update: allowed('update'),
            delete: allowed('delete'),
          },
          policy: {
            mode: own?.mode ?? 'inherit',
            version: own?.version ?? null,
            chatgptOriginals: own?.chatgpt_reader === id,
            managerId: own?.manager_id ?? null,
            create: own?.allow_create ?? true,
            update: own?.allow_update ?? true,
            delete: own?.allow_delete ?? true,
          },
        };
      }
      if (!drive.update || (!admin && !delegated))
        throw new HttpError(
          403,
          '팀 관리자 또는 위임된 담당자만 변경할 수 있습니다.',
        );
      const parsed = input.safeParse(req.body);
      if (!parsed.success)
        throw new HttpError(400, 'AI 작업 권한을 확인하세요.');
      const data = parsed.data;
      if (
        data.chatgptOriginals &&
        (!admin || data.mode !== 'work' || !data.update)
      )
        throw new HttpError(
          403,
          '관리자가 변경 가능한 AI 작업 폴더에서만 본인 ChatGPT에 원본 읽기를 허용할 수 있습니다.',
        );
      if (data.version !== (own?.version ?? null))
        throw new HttpError(409, '설정이 변경되었습니다. 다시 열어 주세요.');
      if (
        data.mode === 'work' &&
        (!admin || blocked || (root && own?.mode !== 'work'))
      )
        throw new HttpError(403, '상위 작업 폴더의 권한을 상속하세요.');
      if (data.mode === 'limit' && !root)
        throw new HttpError(400, '상위 작업 폴더가 필요합니다.');
      if (data.managerId) {
        if (
          !admin ||
          data.mode !== 'work' ||
          !(
            await c.query(
              `SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
          WHERE m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' FOR SHARE OF m,a`,
              [space, data.managerId],
            )
          ).rowCount
        )
          throw new HttpError(403, '현재 팀의 편집자를 선택하세요.');
      }
      await c.query('DELETE FROM ai_folder_policy WHERE folder_id=$1', [
        folder,
      ]);
      const after =
        data.mode === 'inherit'
          ? null
          : (
              await c.query(
                `INSERT INTO ai_folder_policy
        (folder_id,space_id,mode,allow_create,allow_update,allow_delete,manager_id,delegated,chatgpt_reader)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
                [
                  folder,
                  space,
                  data.mode,
                  data.create && allowed('create'),
                  data.update && allowed('update'),
                  data.delete && allowed('delete'),
                  data.managerId,
                  !admin,
                  data.chatgptOriginals ? id : null,
                ],
              )
            ).rows[0];
      // Retire outstanding transfers even if a later policy change restores access.
      await c.query(
        `WITH RECURSIVE affected(id) AS (
        SELECT $1::uuid UNION ALL SELECT a.artcl_idntfr FROM affected p
        JOIN doc_artcl a ON a.up_artcl_idntfr=p.id WHERE a.doc_space_idntfr=$2
      ), uploads AS (
        DELETE FROM mcp_upld_req WHERE up_artcl_idntfr IN (SELECT id FROM affected)
      ), downloads AS (
        DELETE FROM mcp_download_request WHERE file_id IN (SELECT id FROM affected)
      ) DELETE FROM mcp_trash_cfm WHERE artcl_idntfr IN (SELECT id FROM affected)
          OR artcl_idntfr=ANY($3::uuid[])`,
        [folder, space, item.ids],
      );
      await c.query(
        'INSERT INTO ai_policy_history(space_id,folder_id,actor_id,before_policy,after_policy) VALUES($1,$2,$3,$4,$5)',
        [space, folder, id, own ?? null, after],
      );
      return { saved: true };
    });
    res.json(result);
  });
  return router;
}
