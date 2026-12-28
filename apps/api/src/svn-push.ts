import express from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { openSecret } from '../../../scripts/recovery/storage.mjs';
import type { Settings } from './drive.js';
import { HttpError, transaction, lockSpace } from './drive-db.js';
import { sha256 } from './drive-create.js';
import { tree } from './drive-reads.js';
import { storageFor } from './object-storage.js';
import {
  planCommit,
  svnRemote,
  type Remote,
  type Baseline,
  type Change,
  type Local,
} from './svn-commit.js';
import { planPull, pullChoices, fileUpdates } from './svn-folder-pull.js';
import {
  svnPullSource,
  hiddenPath,
  maxBatchBytes,
  maxFileBytes,
} from './svn-pull-source.js';

type Actor = { id: string; space_id: number };
type Credentials = Parameters<typeof svnRemote>[0];
type Data = Local & {
  childCount: number;
  storage_id: number;
  key: string;
  size: number;
};
type Link = {
  push_create: boolean;
  push_update: boolean;
  push_delete: boolean;
  allow_create: boolean;
  allow_update: boolean;
  allow_delete: boolean;
  directory: string;
  address: string;
  username: string;
  sealed_password: string;
  connection_id: string;
  binding_id: string;
  repository_uuid: string | null;
  sync_baseline: Baseline[];
};
function validate(value: unknown) {
  const id = z.uuid().safeParse(value);
  if (!id.success) throw new HttpError(400, '대상을 확인하세요.');
  return id.data;
}
function key(c: Change) {
  return JSON.stringify([
    c.id,
    c.action,
    c.from,
    c.path,
    c.hash,
    c.revision,
    c.etag,
    c.group,
  ]);
}

async function binding(
  db: pg.Pool | pg.PoolClient,
  actor: Actor,
  folder: string,
  connection: string,
  locked = false,
): Promise<Link> {
  const {
    rows: [row],
  } = await db.query(
    `SELECT p.directory,
 p.push_create AND drive_root_allowed($2,$3,root.storage_id,'create') AS push_create,
 p.push_update AND drive_root_allowed($2,$3,root.storage_id,'update') AS push_update,
 p.push_delete AND drive_root_allowed($2,$3,root.storage_id,'delete') AS push_delete,
 p.allow_create AND drive_root_allowed($2,$3,root.storage_id,'create') AS allow_create,
 p.allow_update AND drive_root_allowed($2,$3,root.storage_id,'update') AS allow_update,
 p.allow_delete AND drive_root_allowed($2,$3,root.storage_id,'delete') AS allow_delete,
 p.connection_id AS binding_id,p.repository_uuid,p.sync_baseline,
 own.address,own.username,own.id AS connection_id,own.sealed_password
 FROM svn_folder_policy p JOIN doc_artcl root ON root.artcl_idntfr=p.folder_id AND root.doc_space_idntfr=p.space_id
 JOIN personal_svn_connection source ON p.connection_id=source.id
 JOIN personal_svn_connection own ON own.address=source.address AND own.id=$4 AND own.account_id=$2
 JOIN doc_space_acs_authrt m ON m.acnt_idntfr=$2 AND m.doc_space_idntfr=p.space_id
 JOIN user_acnt a ON a.acnt_idntfr=m.acnt_idntfr
 WHERE p.folder_id=$1 AND p.space_id=$3 AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor')
 AND EXISTS(${tree.replaceAll('$1', '$3')} SELECT 1 FROM tree WHERE artcl_idntfr=$1)
 ${locked ? 'FOR UPDATE OF p FOR SHARE OF own,m,a' : ''}`,
    [folder, actor.id, actor.space_id, connection],
  );
  if (!row)
    throw new HttpError(
      403,
      '연결된 폴더와 본인의 SVN 계정 및 팀 편집 권한을 확인하세요.',
    );
  return row;
}
async function local(
  db: pg.Pool | pg.PoolClient,
  actor: Actor,
  folder: string,
  link: Link,
) {
  const { rows } = await db.query<Data>(
    tree +
      ` SELECT f.artcl_idntfr AS id, array_to_string(f.path[array_position(f.ids,$2::uuid)+1:],'/') AS path,
 f.s3_objt_key IS NULL AS folder,f.file_sha256 AS hash,f.cn_ver_no AS revision,f.storage_id,f.s3_objt_key AS key,f.file_sz::float8 AS size,
 (SELECT count(*)::int FROM doc_artcl child WHERE child.up_artcl_idntfr=f.artcl_idntfr AND child.del_grp_idntfr IS NULL) AS "childCount",
 EXISTS(SELECT 1 FROM svn_folder_policy p WHERE p.folder_id=ANY(f.ids[array_position(f.ids,$2::uuid)+1:])) AS protected,
 (SELECT a.user_eml_addr FROM chg_hstry h JOIN user_acnt a ON a.acnt_idntfr=h.oprtr_acnt_idntfr WHERE h.trgt_idntfr=f.artcl_idntfr ORDER BY h.chg_hstry_sn DESC LIMIT 1) AS author
 FROM tree f WHERE $2=ANY(ids) AND f.artcl_idntfr<>$2 ORDER BY f.artcl_idntfr LIMIT 2001`,
    [actor.space_id, folder],
  );
  if (rows.length > 2000)
    throw new HttpError(413, '더 작은 폴더를 선택하세요.');
  const deleted = (
    await db.query(
      `SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2::uuid[]) AND del_grp_idntfr IS NOT NULL`,
      [actor.space_id, link.sync_baseline.map((b) => b.id)],
    )
  ).rows;
  return { rows, deleted: new Set<string>(deleted.map((x) => x.artcl_idntfr)) };
}
function plan(
  items: Awaited<ReturnType<typeof local>>,
  link: Link,
  remote: Awaited<ReturnType<Remote['snapshot']>>,
) {
  if (link.repository_uuid && link.repository_uuid !== remote.uuid)
    throw new HttpError(409, '저장소 UUID가 변경되었습니다.');
  const changes = planCommit(
    link.sync_baseline,
    items.rows.map(({ storage_id, key, childCount, ...l }) => l),
    remote.items,
    items.deleted,
  );
  const spellings = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const item of [...remote.items, ...items.rows]) {
    const canonical = item.path.normalize('NFC');
    if (spellings.has(canonical) && spellings.get(canonical) !== item.path)
      ambiguous.add(canonical);
    spellings.set(canonical, item.path);
  }
  for (const c of changes) {
    const permitted =
      c.action === 'add'
        ? link.push_create
        : c.action === 'modify'
          ? link.push_update
          : c.action === 'delete'
            ? link.push_delete
            : link.push_create &&
              link.push_delete &&
              (!c.put || link.push_update);
    if (!permitted)
      c.reason ??= 'SVN 연결 설정에서 해당 커밋 작업이 차단되었습니다.';
    if (ambiguous.has(c.path.normalize('NFC')))
      c.reason ??= '동일한 이름의 SVN 경로가 있습니다.';
  }
  const blocked = new Set(changes.filter((c) => c.reason).map((c) => c.group));
  for (const c of changes)
    if (blocked.has(c.group)) c.reason ??= '같은 폴더의 변경 보류';
  return changes;
}
function eligible(approved: Change[], latest: Change[]) {
  const groups = new Set(approved.map((c) => c.group));
  const good = new Set<string>();
  for (const group of groups) {
    const now = latest.filter((c) => c.group === group);
    const old = approved.filter((c) => c.group === group);
    if (
      now.length === old.length &&
      now.every((c) => !c.reason && old.some((prev) => key(prev) === key(c)))
    )
      good.add(group);
  }
  return approved.filter((c) => good.has(c.group));
}

export function svnPush(
  settings: Settings,
  factory?: (credential: Credentials) => Remote,
) {
  const router = express.Router(),
    db = settings.db,
    env = settings.serverEnv ?? process.env;
  const allowed = (env.CIBO_SVN_COMMIT_ORIGINS ?? '')
    .split(',')
    .filter(Boolean);
  function enabled(
    link: Pick<Link, 'address' | 'push_create' | 'push_update' | 'push_delete'>,
  ) {
    return (
      (link.push_create || link.push_update || link.push_delete) &&
      (!!factory || allowed.includes(new URL(link.address).origin))
    );
  }
  function credentials(actor: Actor, link: Link) {
    const password = z
      .string()
      .parse(
        openSecret(
          env,
          JSON.stringify([
            'personal-svn',
            actor.id,
            link.connection_id,
            link.address,
            link.username,
          ]),
          link.sealed_password,
        ),
      );
    const cred = {
      address: link.address,
      directory: link.directory,
      username: link.username,
      password,
    };
    return cred;
  }
  function provider(actor: Actor, link: Link) {
    if (!enabled(link))
      throw new HttpError(403, '이 폴더는 SVN 수동 커밋 대상이 아닙니다.');
    const cred = credentials(actor, link);
    return factory ? factory(cred) : svnRemote(cred, allowed);
  }
  router.get('/:folder', async (req, res) => {
    const u = res.locals.user as Actor,
      folder = validate(req.params.folder);
    const { rows } = await db.query(
      `SELECT c.id,c.username,c.address,p.directory,p.push_create,p.push_update,p.push_delete,p.repository_uuid,c.id=p.connection_id AS owner FROM personal_svn_connection c JOIN personal_svn_connection s ON s.address=c.address
    JOIN svn_folder_policy p ON p.connection_id=s.id WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3`,
      [folder, u.space_id, u.id],
    );
    const history = (
      await db.query(
        'SELECT id,status,message,revision,created_at FROM svn_commit_review WHERE folder_id=$1 AND space_id=$2 AND actor=$3 ORDER BY created_at DESC LIMIT 20',
        [folder, u.space_id, u.id],
      )
    ).rows;
    res.json({
      accounts: rows.map((row) => ({
        id: row.id,
        username: row.username,
        owner: row.owner,
        enabled: enabled(row),
      })),
      history,
    });
  });
  // A status check never creates a review, changes the baseline or invokes submit.
  let checking = 0;
  router.get('/:folder/status', async (req, res) => {
    const actor = res.locals.user as Actor,
      folder = validate(req.params.folder),
      connection = validate(req.query.connectionId);
    const link = await binding(db, actor, folder, connection);
    const canPush = enabled(link),
      canPull = link.binding_id === connection;
    if (!canPull && !canPush)
      throw new HttpError(403, '이 계정으로 연결 상태를 확인할 수 없습니다.');
    if (checking >= 3)
      throw new HttpError(429, '상태 조회 중입니다. 잠시 후 다시 확인하세요.');
    checking++;
    try {
      const read = async () => {
        if (canPush) return provider(actor, link).snapshot();
        const { address, directory, username, password } = credentials(
          actor,
          link,
        );
        return {
          uuid: link.repository_uuid ?? '',
          revision: null,
          items: await svnPullSource(
            address,
            directory,
            username,
            password,
          ).list(true, true),
        };
      };
      const remote = await read();
      const fresh = await binding(db, actor, folder, connection);
      if (
        link.binding_id !== fresh.binding_id ||
        link.directory !== fresh.directory ||
        link.sealed_password !== fresh.sealed_password ||
        (fresh.repository_uuid && remote.uuid !== fresh.repository_uuid)
      )
        throw new HttpError(409, '저장소 연결이 변경되었습니다.');
      const data = await local(db, actor, folder, fresh);
      const includeHidden = req.query.hidden === '1',
        recursive = req.query.children !== '0';
      const visible = (item: { path: string; folder: boolean }) =>
        (includeHidden || !hiddenPath(item.path)) &&
        (recursive || (!item.folder && !item.path.includes('/')));
      const files = remote.items.filter(visible);
      const localRows = data.rows.filter(visible).map((x) => ({
        ...x,
        nested: !!x.protected,
        hasChildren:
          x.folder && data.rows.some((c) => c.path.startsWith(x.path + '/')),
      }));
      const incoming = pullChoices(
        planPull(files, localRows, fresh.sync_baseline.filter(visible), {
          create: fresh.allow_create,
          update: fresh.allow_update,
          delete: fresh.allow_delete,
        }),
        files,
        localRows,
      );
      const outgoing = plan(data, fresh, {
        ...remote,
        revision: remote.revision ?? 0,
      }).filter((c) => !hiddenPath(c.path) && !c.protected);
      const localPaths = new Set(
        outgoing.flatMap((c) => (c.from ? [c.from, c.path] : [c.path])),
      );
      const byPath = new Map(data.rows.map((x) => [x.path, x]));
      const receive = incoming
        .filter((c) => !localPaths.has(c.path))
        .map((c) => ({
          ...c,
          id: byPath.get(c.path)?.id,
          afterChildren: canPull && c.afterChildren,
          reason:
            c.reason || (!canPull ? '연결 소유자만 가져올 수 있습니다.' : null),
        }));
      const send = outgoing.map((c) => ({
        ...c,
        size: byPath.get(c.path)?.size ?? 0,
        reason:
          c.reason || (!canPush ? 'SVN 커밋이 비활성화되어 있습니다.' : null),
      }));
      res.json({
        revision: remote.revision,
        canPull,
        fileUpdates: fileUpdates(incoming, files, localRows, fresh.sync_baseline, canPull && fresh.allow_update, fresh.binding_id, fresh.directory),
        canPush,
        receive,
        send,
        checkedAt: new Date().toISOString(),
      });
    } finally {
      checking--;
    }
  });
  router.post('/:folder/preview', async (req, res) => {
    const u = res.locals.user as Actor,
      folder = validate(req.params.folder),
      conn = validate(req.body?.connectionId);
    const message = z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .safeParse(req.body?.message);
    if (!message.success) throw new HttpError(400, '커밋 메시지를 입력하세요.');
    const link = await binding(db, u, folder, conn);
    if (!enabled(link)) throw new HttpError(403,'이 드라이브에 SVN 커밋 권한이 없습니다.');
    const remote = await provider(u, link).snapshot();
    let changes = plan(await local(db, u, folder, link), link, remote);
    if (req.body.itemIds !== undefined) {
      const parsed = z
        .array(z.uuid())
        .min(1)
        .max(100)
        .safeParse(req.body.itemIds);
      if (!parsed.success) throw new HttpError(400, '선택 항목을 확인하세요.');
      const ids = new Set(parsed.data);
      const picked = changes.filter((c) => ids.has(c.id));
      if (
        picked.length !== ids.size ||
        picked.some(
          (c) =>
            c.folder ||
            c.reason ||
            !['add', 'modify'].includes(c.action) ||
            c.group !== c.id ||
            changes.some((x) => x.id !== c.id && x.group === c.group),
        )
      )
        throw new HttpError(
          409,
          '대상 파일이 변경되었거나 상위 폴더와 함께 검토해야 합니다.',
        );
      changes = picked;
    }
    const {
      rows: [review],
    } = await db.query(
      `INSERT INTO svn_commit_review(folder_id,space_id,actor,connection_id,binding_id,directory,repository_uuid,base_revision,message,changes)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,expires_at`,
      [
        folder,
        u.space_id,
        u.id,
        conn,
        link.binding_id,
        link.directory,
        remote.uuid,
        remote.revision,
        message.data,
        JSON.stringify(changes),
      ],
    );
    res.json({
      ...review,
      changes,
      account: link.username,
      revision: remote.revision,
      message: message.data,
    });
  });
  router.post('/:folder/:review/:action', async (req, res) => {
    const u = res.locals.user as Actor,
      folder = validate(req.params.folder),
      id = validate(req.params.review);
    const action = req.params.action;
    const params = [id, folder, u.id, u.space_id];
    const where = 'id=$1 AND folder_id=$2 AND actor=$3 AND space_id=$4';
    const row = (
      await db.query('SELECT * FROM svn_commit_review WHERE ' + where, params)
    ).rows[0];
    if (!row) throw new HttpError(404, '검토 내역을 찾을 수 없습니다.');
    if (action === 'reject') {
      if (
        !(
          await db.query(
            "UPDATE svn_commit_review SET status='rejected' WHERE " +
              where +
              " AND status='pending'",
            params,
          )
        ).rowCount
      )
        throw new HttpError(409, '이미 처리되었습니다.');
      return res.sendStatus(204);
    }
    const recover = action === 'verify';
    if (
      recover
        ? !['running', 'uncertain'].includes(row.status)
        : action !== 'approve' ||
          row.status !== 'pending' ||
          req.body?.confirmed !== true ||
          new Date(row.expires_at).getTime() <= Date.now()
    )
      throw new HttpError(409, '만료되었거나 이미 사용된 승인입니다.');
    const link = await binding(db, u, folder, row.connection_id);
    if (link.binding_id !== row.binding_id || link.directory !== row.directory)
      throw new HttpError(409, '연결 경로가 변경되었습니다.');
    const repo = provider(u, link);
    let changes: Change[] = row.changes,
      skipped = 0;
    if (!recover) {
      const selection = z
        .array(z.uuid())
        .min(1)
        .max(2000)
        .safeParse(req.body?.groups);
      if (!selection.success)
        throw new HttpError(400, '검토할 항목을 선택하세요.');
      const approved = changes.filter(
        (c) => !c.reason && selection.data.includes(c.group),
      );
      if (
        approved.some((c) => c.action === 'delete') &&
        req.body?.deleteConfirmed !== true
      )
        throw new HttpError(400, 'SVN 삭제를 별도로 확인하세요.');
      const remote = await repo.snapshot();
      if (remote.uuid !== row.repository_uuid)
        throw new HttpError(409, '저장소가 변경되었습니다.');
      const snapshot = await local(db, u, folder, link);
      changes = eligible(approved, plan(snapshot, link, remote));
      const files = new Map<string, Buffer>();
      let total = 0;
      for (const change of changes.filter((c) => c.put)) {
        const target = snapshot.rows.find((x) => x.id === change.id)!;
        total += target.size;
        if (target.size > maxFileBytes || total > maxBatchBytes)
          throw new HttpError(413, '선택한 파일의 크기 한도를 초과했습니다.');
        const { s3, bucket } = await storageFor(settings, target.storage_id);
        const object = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: target.key }),
          { abortSignal: AbortSignal.timeout(30000) },
        );
        if (!object.Body || object.ContentLength !== target.size)
          throw new HttpError(409, '원본 크기가 달라졌습니다.');
        const bytes = Buffer.from(await object.Body.transformToByteArray());
        if (sha256(bytes) !== change.hash)
          throw new HttpError(409, '원본이 달라졌습니다.');
        files.set(change.id, bytes);
      }
      await transaction(db, async (c) => {
        await lockSpace(c, u.space_id);
        const fresh = await binding(c, u, folder, row.connection_id, true);
        if (!enabled(fresh))
          throw new HttpError(403, '커밋 적용 범위가 변경되었습니다.');
        if (
          fresh.binding_id !== link.binding_id ||
          fresh.directory !== link.directory ||
          fresh.sealed_password !== link.sealed_password
        )
          throw new HttpError(409, '연결이 변경되었습니다.');
        changes = eligible(
          changes,
          plan(await local(c, u, folder, fresh), fresh, remote),
        );
        if (!changes.length)
          throw new HttpError(409, '승인할 변경이 없습니다. 다시 검토하세요.');
        skipped = approved.length - changes.length;
        const accepted = await c.query(
          "UPDATE svn_commit_review SET status='running',approved_at=now(),changes=$5,base_revision=$6 WHERE " +
            where +
            " AND status='pending' AND expires_at>now()",
          [...params, JSON.stringify(changes), remote.revision],
        );
        if (!accepted.rowCount)
          throw new HttpError(409, '승인을 다시 확인하세요.');
      });
      row.base_revision = remote.revision;
      try {
        await repo.submit(id, remote.revision, row.message, changes, files);
      } catch {
        await db.query(
          "UPDATE svn_commit_review SET status='uncertain' WHERE id=$1 AND status='running'",
          [id],
        );
      }
    }
    const revision = await repo.receipt(id, Number(row.base_revision));
    if (!revision) return res.status(202).json({ status: 'uncertain', id });
    await repo.verify(changes, revision);
    const after = await repo.snapshot();
    if (after.uuid !== row.repository_uuid || after.revision !== revision)
      return res.status(202).json({ status: 'uncertain', id, revision });
    const seen = new Map(after.items.map((r) => [r.path, r]));
    await transaction(db, async (c) => {
      await lockSpace(c, u.space_id);
      const fresh = await binding(c, u, folder, row.connection_id, true);
      if (!enabled(fresh))
        throw new HttpError(403, '커밋 적용 범위가 변경되었습니다.');
      if (
        fresh.binding_id !== row.binding_id ||
        fresh.directory !== row.directory
      )
        throw new HttpError(409, '저장소 연결이 변경되었습니다.');
      const baseline = new Map(fresh.sync_baseline.map((b) => [b.id, b]));
      for (const change of changes) {
        if (change.from && change.from !== change.path && seen.has(change.from))
          throw new HttpError(409, '이전 경로가 남아 있습니다.');
        if (change.action === 'delete') {
          if (seen.has(change.path))
            throw new HttpError(409, '삭제가 확인되지 않았습니다.');
          baseline.delete(change.id);
        } else {
          const r = seen.get(change.path);
          if (!r || r.folder !== change.folder)
            throw new HttpError(409, '반영 경로가 다릅니다.');
          baseline.set(change.id, {
            id: change.id,
            path: change.path,
            folder: change.folder,
            hash: change.hash,
            etag: r.etag,
          });
        }
        await c.query(
          `UPDATE ai_event SET svn_revision=$2 WHERE file_id=$1 AND svn_revision IS NULL AND restored_at IS NULL
      AND after_state->>'sha256' IS NOT DISTINCT FROM $3 AND job_id IN (SELECT id FROM ai_job WHERE space_id=$4)`,
          [change.id, revision, change.hash, u.space_id],
        );
      }
      if (
        !(
          await c.query(
            "UPDATE svn_commit_review SET status='done',revision=$5,completed_at=now() WHERE " +
              where +
              " AND status IN ('running','uncertain')",
            [...params, revision],
          )
        ).rowCount
      )
        throw new HttpError(409, '이미 확인된 커밋입니다.');
      await c.query(
        'UPDATE svn_folder_policy SET sync_baseline=$2,repository_uuid=$3 WHERE folder_id=$1',
        [folder, JSON.stringify([...baseline.values()]), after.uuid],
      );
    });
    res.json({
      status: 'done',
      id,
      revision,
      applied: changes.length,
      skipped,
    });
  });
  return router;
}
