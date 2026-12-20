import {track} from './ai-job-log.js';
import { checkAiChange } from './ai-folders.js';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { writer } from './mcp-write.js';
import { HttpError, lockSpace, nameOf, transaction } from './drive-db.js';
import { changeEntry } from './entry-routes.js';
import { tree } from './drive-reads.js';

type Action = 'trash' | 'restore';
async function inspect(
  client: pg.PoolClient,
  space: number,
  id: string,
  action: Action,
  name?: string,
) {
  await checkAiChange(client,space,id,action);
  // Only a live parent can receive a restored batch. Separately trashed children
  // stay outside both the displayed count and the underlying web mutation.
  const {
    rows: [item],
  } = await client.query(
    tree +
      `,
    subtree AS (
      SELECT a.* FROM doc_artcl a
      WHERE a.artcl_idntfr=$2 AND a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NOT DISTINCT FROM $3::uuid
      UNION ALL
      SELECT c.* FROM doc_artcl c JOIN subtree p ON c.up_artcl_idntfr=p.artcl_idntfr
      WHERE c.doc_space_idntfr=$1 AND c.del_grp_idntfr IS NOT DISTINCT FROM $3::uuid
    )
    SELECT a.artcl_nm AS name, parent.path, a.s3_objt_key IS NULL AS folder,
      (SELECT count(s3_objt_key)::int FROM subtree) AS files,
      (SELECT encode(sha256(convert_to(string_agg(jsonb_build_array(artcl_idntfr,up_artcl_idntfr,artcl_nm,cn_ver_no,del_dt)::text,',' ORDER BY artcl_idntfr),'UTF8')),'hex') FROM subtree) AS signature
    FROM subtree a JOIN tree parent ON parent.artcl_idntfr=a.up_artcl_idntfr
    WHERE a.artcl_idntfr=$2`,
    [space, id, action === 'restore' ? id : null],
  );
  if (!item) throw new HttpError(404, '대상과 상위 폴더의 상태를 확인하세요.');
  const path: string[] = [...item.path, item.name];
  const destinationPath: string[] = [...item.path, name ?? item.name];
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([path, destinationPath, item.signature]))
    .digest('hex');
  return {
    path,
    destinationPath,
    folder: Boolean(item.folder),
    fileCount: Number(item.files),
    fingerprint,
  };
}

export async function listTrash(
  db: pg.Pool,
  hash: string,
  limit: number,
  offset: number,
) {
  return transaction(db, async (c) => {
    const user = await writer(c, hash, true, 'trash');
    const { rows } = await c.query(
      `SELECT artcl_idntfr AS id,artcl_nm AS name,s3_objt_key IS NULL AS folder,del_dt AS "trashedAt"
      FROM doc_artcl WHERE doc_space_idntfr=$1 AND del_grp_idntfr=artcl_idntfr AND ai_allowed($1,artcl_idntfr,'read') ORDER BY del_dt DESC,artcl_idntfr LIMIT $2 OFFSET $3`,
      [user.space_id, limit + 1, offset],
    );
    return {
      entries: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  });
}

export async function previewTrash(
  db: pg.Pool,
  hash: string,
  id: string,
  action: Action,
  restoreName?: string,jobId?:string,
) {
  if (action === 'trash' && restoreName !== undefined)
    throw new HttpError(400, '복원할 때만 새 이름을 지정할 수 있습니다.');
  const name = restoreName === undefined ? undefined : nameOf(restoreName);
  return transaction(db, async (c) => {
    const user = await writer(c, hash, true, 'trash');
    await lockSpace(c, user.space_id);
    const { fingerprint, ...preview } = await inspect(
      c,
      user.space_id,
      id,
      action,
      name,
    );
    const confirmationId = randomUUID();
    await c.query(
      `INSERT INTO mcp_trash_cfm(tkn_idntfr,cfm_idntfr,artcl_idntfr,job_type_cd,restore_nm,snapshot_hash,job_id,expry_dt)
      VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '5 minutes') ON CONFLICT(tkn_idntfr)
      DO UPDATE SET job_id=excluded.job_id,cfm_idntfr=excluded.cfm_idntfr,artcl_idntfr=excluded.artcl_idntfr,job_type_cd=excluded.job_type_cd,
      restore_nm=excluded.restore_nm,snapshot_hash=excluded.snapshot_hash,expry_dt=excluded.expry_dt`,
      [user.token_id, confirmationId, id, action, name ?? null, fingerprint,jobId??null],
    );
    return { id, action, ...preview, confirmationId, expiresInSeconds: 300 };
  });
}

export async function confirmTrash(
  db: pg.Pool,
  hash: string,
  confirmationId: string,
) {
  return transaction(db, async (c) => {
    const user = await writer(c, hash, true, 'trash');
    await lockSpace(c, user.space_id);
    const {
      rows: [plan],
    } = await c.query(
      `SELECT * FROM mcp_trash_cfm WHERE tkn_idntfr=$1 AND cfm_idntfr=$2 AND expry_dt>now() FOR UPDATE`,
      [user.token_id, confirmationId],
    );
    if (!plan)
      throw new HttpError(
        409,
        '확인이 만료되었거나 사용되었습니다. 대상을 다시 확인하세요.',
      );
    const id = plan.artcl_idntfr,
      action: Action = plan.job_type_cd;
    const { fingerprint, ...preview } = await inspect(
      c,
      user.space_id,
      id,
      action,
      plan.restore_nm ?? undefined,
    );
    if (fingerprint !== plan.snapshot_hash)
      throw new HttpError(
        409,
        '대상 경로나 하위 항목이 바뀌었습니다. 다시 확인하세요.',
      );
    await track(c,user,plan.job_id);
    await changeEntry(c, user, id, action, {
      name: plan.restore_nm ?? undefined,
    });
    await c.query('DELETE FROM mcp_trash_cfm WHERE tkn_idntfr=$1', [
      user.token_id,
    ]);
    return { id, action, ...preview };
  });
}
