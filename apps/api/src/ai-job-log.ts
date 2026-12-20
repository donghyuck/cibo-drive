import type pg from 'pg';
import { HttpError } from './drive-db.js';
type Actor = { id: string; space_id: number; token_id: string };
export async function jobFor(
  c: pg.PoolClient,
  user: Actor,
  id?: string,
  title?: string,
) {
  if (id) {
    const valid = await c.query(
      'SELECT 1 FROM ai_job WHERE id=$1 AND actor=$2 AND space_id=$3 AND active_until>now() AND closed_at IS NULL FOR SHARE',
      [id, user.id, user.space_id],
    );
    if (!valid.rowCount)
      throw new HttpError(
        409,
        'AI 작업이 종료되었거나 현재 계정의 작업이 아닙니다.',
      );
    return id;
  }
  const {
    rows: [job],
  } = await c.query(
    `INSERT INTO ai_job(space_id,actor,client_name,title,active_until,explicit_job)
 SELECT doc_space_idntfr,acnt_idntfr,coalesce(oauth_clnt_id,tkn_nm),$4,now()+interval '24 hours',$5
 FROM mcp_acs_tkn WHERE tkn_idntfr=$1 AND acnt_idntfr=$2 AND doc_space_idntfr=$3 RETURNING id`,
    [user.token_id, user.id, user.space_id, title ?? '파일 작업', !!title],
  );
  if (!job) throw new HttpError(403, '연결을 확인하세요.');
  return job.id as string;
}
export async function track(c: pg.PoolClient, user: Actor, id?: string) {
  const job = await jobFor(c, user, id);
  await c.query("SELECT set_config('cibo.ai_job',$1,true)", [job]);
  return job;
}
export async function jobReport(db: pg.Pool, actor: Actor, jobId: string) {
  const {
    rows: [job],
  } = await db.query(
    `SELECT id,title,active_until AS "activeUntil" FROM ai_job WHERE actor=$1 AND space_id=$2 AND id=$3`,
    [actor.id, actor.space_id, jobId],
  );
  if (!job) throw new HttpError(404, '작업을 찾을 수 없습니다.');
  const { rows } = await db.query(
    `SELECT file_id AS "fileId",action,after_state AS result,restored_at AS "restoredAt",svn_revision AS "svnRevision"
 FROM ai_event WHERE job_id=$1 AND ai_allowed($2,file_id,'read') ORDER BY created_at`,
    [jobId, actor.space_id],
  );
  const { rows: holds } = await db.query(
    `SELECT repl_artcl_idntfr AS "fileId",conflict->>'code' AS reason FROM mcp_upld_req
 WHERE job_id=$1 AND conflict IS NOT NULL AND expry_dt>now() AND ai_allowed($2,repl_artcl_idntfr,'read')`,
    [jobId, actor.space_id],
  );
  return { ...job, changes: rows, holds };
}
