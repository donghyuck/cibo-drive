import { createHash } from 'node:crypto';
import type pg from 'pg';
import { tree } from './drive-reads.js';
import { HttpError } from './drive-db.js';

type Actor = { id: string; space_id: number };

// Only count live Drive items. SVN-only placeholders and earlier trash groups
// are outside this operation. Never return connection IDs to the browser.
export async function folderImpact(
  db: pg.Pool | pg.PoolClient,
  u: Actor,
  id: string,
) {
  const {
    rows: [row],
  } = await db.query(
    tree +
      `
  , items AS (SELECT * FROM tree WHERE $2=ANY(ids)),
  links AS (
    SELECT p.folder_id,p.connection_id,p.directory,p.xmin::text AS revision,
      (c.account_id=$3 OR m.team_role_cd='admin') AND m.team_role_cd IN ('editor','admin') AS manage,
      EXISTS(SELECT FROM svn_commit_review r WHERE r.folder_id=p.folder_id AND r.space_id=$1
        AND r.status IN ('running','uncertain')) AS busy
    FROM items i JOIN svn_folder_policy p ON p.folder_id=i.artcl_idntfr AND p.space_id=$1
    JOIN personal_svn_connection c ON c.id=p.connection_id
    LEFT JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=$1 AND m.acnt_idntfr=$3
  )
  SELECT i.artcl_nm,i.up_artcl_idntfr,
    (SELECT count(*)::int FROM items WHERE s3_objt_key IS NULL AND artcl_idntfr<>$2) folders,
    (SELECT count(*)::int FROM items WHERE s3_objt_key IS NOT NULL) files,
    (SELECT json_agg(l ORDER BY folder_id) FROM links l) links
  FROM items i WHERE i.artcl_idntfr=$2 AND i.s3_objt_key IS NULL`,
    [u.space_id, id, u.id],
  );
  if (!row) throw new HttpError(404, '폴더를 찾을 수 없습니다.');
  const links: { folder_id: string; manage: boolean; busy: boolean }[] =
    row.links ?? [];
  const direct = links.find((l) => l.folder_id === id);
  return {
    folders: row.folders,
    files: row.files,
    connections: links.length,
    linked: !!direct,
    canDisconnect: !!direct?.manage,
    busy: links.some((l) => l.busy),
    token: createHash('sha256')
      .update(JSON.stringify([u.id, u.space_id, id, row]))
      .digest('hex'),
    linkedIds: links.map((l) => l.folder_id),
  };
}

export async function confirmFolderAction(
  client: pg.PoolClient,
  u: Actor,
  id: string,
  action: 'trash' | 'disconnect',
  token: unknown,
) {
  const plan = await folderImpact(client, u, id);
  if (action === 'disconnect' && !plan.canDisconnect)
    throw new HttpError(
      403,
      '연결 소유자 또는 팀 관리자만 SVN 연결을 해제할 수 있습니다.',
    );
  if (plan.busy)
    throw new HttpError(
      409,
      '진행 중이거나 결과가 확인되지 않은 SVN 커밋을 먼저 확인하세요.',
    );
  if ((plan.connections || token !== undefined) && plan.token !== token)
    throw new HttpError(
      409,
      '폴더 또는 SVN 연결 정보가 변경되었습니다. 창을 닫고 다시 확인하세요.',
    );
  if (!plan.connections) return;
  const affected = action === 'disconnect' ? [id] : plan.linkedIds;
  await client.query(
    "UPDATE svn_commit_review SET status='cancelled' WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) AND status='pending'",
    [u.space_id, affected],
  );
  if (action === 'disconnect') {
    const removed = await client.query(
      'DELETE FROM svn_folder_policy WHERE space_id=$1 AND folder_id=$2',
      [u.space_id, id],
    );
    if (!removed.rowCount) throw new HttpError(409, '이미 해제된 연결입니다.');
  }
}
