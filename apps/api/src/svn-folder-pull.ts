import express from 'express';
import type pg from 'pg';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, transaction, lockSpace } from './drive-db.js';
import { folder } from './drive-reads.js';
import { changeEntry } from './entry-routes.js';
import {
  writeEntry,
  discardUncommittedObject,
  type StoredObject,
} from './drive-create.js';
import { requireStorageWrite, storageOwnedBy } from './object-storage.js';
import { openSecret } from '../../../scripts/recovery/storage.mjs';
import {
  hiddenPath,
  svnPullSource,
  maxFileBytes,
  maxBatchBytes,
  type SourceItem,
} from './svn-pull-source.js';

type Local = {
  path: string;
  id: string;
  folder: boolean;
  revision: number;
  hash: string | null;
  nested: boolean;
  hasChildren?: boolean;
  childCount?: number;
};
type Base = {
  path: string;
  id: string;
  etag: string;
  hash: string | null;
  folder: boolean;
};
type Policy = { create: boolean; update: boolean; delete: boolean };
type Action = keyof Policy;
type Change = {
  path: string;
  action: Action;
  folder: boolean;
  reason: string | null;
  afterChildren?: boolean;
  size: number;
};
const parent = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf('/')));
const byPath = <T extends { path: string }>(rows: T[]) =>
  new Map(rows.map((item) => [item.path, item]));
const sortPaths = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

const localConflict = '팀 폴더 변경 또는 이름 충돌';
const deferredFolder = '하위 항목 처리 후 다시 확인';

export function planPull(
  remote: SourceItem[],
  local: Local[],
  baseline: Base[],
  policy: Policy,
) {
  const src = byPath(remote),
    dest = byPath(local),
    old = byPath(baseline),
    changes: Change[] = [];
  const blocked = new Set<string>();
  for (const path of [...new Set([...src.keys(), ...old.keys()])].sort()) {
    const r = src.get(path),
      l = dest.get(path),
      b = old.get(path);
    if (!r && !l) continue;
    const action: Action = r ? (b ? 'update' : 'create') : 'delete';
    const localMatches =
      b && l && l.id === b.id && l.folder === b.folder && l.hash === b.hash;
    if (
      r &&
      b &&
      localMatches &&
      r.etag === b.etag &&
      r.folder === b.folder &&
      !l?.nested
    )
      continue;
    let reason: string | null = null;
    if (l?.nested || blocked.has(parent(path)))
      reason = '상위 폴더 제외 또는 별도 연결';
    else if (
      (!b && l) ||
      (b && !localMatches) ||
      (l && r && l.folder !== r.folder)
    )
      reason = localConflict;
    else if (!policy[action]) reason = '동기화 권한 꺼짐';
    else if (r && !r.folder && r.size > maxFileBytes)
      reason = '단일 파일 크기 한도 초과';
    if (reason && (r?.folder || l?.folder)) blocked.add(path);
    // Defer the parent itself, but allow individually reviewed children to move to trash.
    if (
      !reason &&
      action === 'delete' &&
      l?.folder &&
      (l.hasChildren ?? local.some((entry) => parent(entry.path) === path))
    )
      reason = deferredFolder;
    changes.push({
      path,
      action,
      folder: r?.folder ?? l!.folder,
      reason,
      size: r?.size ?? 0,
    });
  }
  // Only let a parent join the approved plan if ALL its live children
  // (including hidden and nested entries) are accounted for and removable.
  const children = new Map<string, Local[]>();
  for (const item of local) {
    const dir = parent(item.path);
    const siblings = children.get(dir) ?? [];
    siblings.push(item);
    children.set(dir, siblings);
  }
  const byChange = byPath(changes);
  for (const c of [...changes].reverse()) {
    if (c.reason !== deferredFolder) continue;
    const entries = children.get(c.path) ?? [];
    if (
      entries.length &&
      entries.length === dest.get(c.path)?.childCount &&
      entries.every((item) => {
        const child = byChange.get(item.path);
        return (
          child?.action === 'delete' && (!child.reason || child.afterChildren)
        );
      })
    )
      c.afterChildren = true;
  }
  return changes;
}

// Link the selection to the exact remote metadata and local version displayed.
export function pullChoices(
  changes: Change[],
  remote: SourceItem[],
  local: Local[],
) {
  const src = byPath(remote),
    dest = byPath(local);
  return changes.map((c) => {
    const item = dest.get(c.path);
    const choice = createHash('sha256')
      .update(
        JSON.stringify([
          c.path,
          c.action,
          c.folder,
          c.size,
          src.get(c.path)?.etag,
          item?.id,
          item?.hash,
          item?.revision,
        ]),
      )
      .digest('hex')
      .slice(0, 24);
    return { ...c, choice };
  });
}

// Separate from normal pulls: a local conflict is never preselected or
// eligible for a batch. Only the confirmed file ID at the same path can win.
export function fileUpdates(
  changes: ReturnType<typeof pullChoices>,
  remote: SourceItem[],
  local: Local[],
  baseline: Base[],
  allowUpdate: boolean,
  connectionId: string,
  directory: string,
) {
  if (!allowUpdate) return [];
  const src = byPath(remote),
    dest = byPath(local),
    old = byPath(baseline);
  const boundPaths = new Map(baseline.map((b) => [b.id, b.path]));
  return changes.flatMap((c) => {
    const r = src.get(c.path),
      l = dest.get(c.path),
      b = old.get(c.path);
    if (
      !r ||
      !l ||
      r.folder ||
      l.folder ||
      l.nested ||
      hiddenPath(c.path) ||
      !r.etag ||
      r.size > maxFileBytes ||
      (b && (b.id !== l.id || b.folder || b.etag === r.etag)) ||
      (boundPaths.has(l.id) && boundPaths.get(l.id) !== c.path) ||
      (c.reason && c.reason !== localConflict)
    )
      return [];
    const choice = createHash('sha256')
      .update(
        JSON.stringify([
          'overwrite',
          connectionId,
          directory,
          c.choice,
          !!c.reason,
        ]),
      )
      .digest('hex')
      .slice(0, 24);
    return [
      {
        ...c,
        choice,
        action: 'update' as const,
        id: l.id,
        conflict: !!c.reason,
        reason: null,
      },
    ];
  });
}

export function svnFolderPull(
  settings: Pick<
    Settings,
    'db' | 'serverEnv' | 's3' | 'bucket' | 'resolveStorage'
  >,
  sessionHash: (req: express.Request) => string,
  source = svnPullSource,
) {
  const router = express.Router();
  type Actor = { id: string; space_id: number };
  async function policy(
    client: pg.Pool | pg.PoolClient,
    id: string,
    actor: Actor,
    session: string,
    locked = false,
  ) {
    const {
      rows: [row],
    } = await client.query(
      `SELECT p.directory,p.allow_create AS create,p.allow_update AS update,p.allow_delete AS delete,
      p.sync_baseline AS baseline,c.id,c.address,c.username,c.sealed_password
      FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=c.account_id
      JOIN user_acnt a ON a.acnt_idntfr=m.acnt_idntfr
      JOIN lgn_ssn sess ON sess.acnt_idntfr=c.account_id AND sess.ssn_tkn_sha256=$4 AND sess.expry_dt>now() AND sess.active_space_idntfr=p.space_id
      WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3 AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('editor','admin')
      ${locked ? 'FOR UPDATE OF p FOR SHARE OF c,m,a,sess' : ''}`,
      [id, actor.space_id, actor.id, session],
    );
    if (!row)
      throw new HttpError(403, '연결 소유자 및 팀 편집 권한이 필요합니다.');
    return row;
  }
  async function localItems(
    client: pg.Pool | pg.PoolClient,
    id: string,
    space: number,
    includeHidden: boolean,
    includeSubfolders: boolean,
  ) {
    const { rows } = await client.query<Local>(
      `WITH RECURSIVE items AS (
      SELECT a.artcl_idntfr AS id,a.artcl_nm::text AS path,a.s3_objt_key IS NULL AS folder,a.cn_ver_no AS revision,a.file_sha256 AS hash,
        EXISTS(SELECT 1 FROM svn_folder_policy p WHERE p.folder_id=a.artcl_idntfr) AS nested
        FROM doc_artcl a WHERE a.up_artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND a.del_grp_idntfr IS NULL AND ($3::boolean OR left(a.artcl_nm,1)<>'.') AND ${storageOwnedBy('a.storage_id', '$2')}
      UNION ALL SELECT a.artcl_idntfr,i.path||'/'||a.artcl_nm,a.s3_objt_key IS NULL,a.cn_ver_no,a.file_sha256,
        EXISTS(SELECT 1 FROM svn_folder_policy p WHERE p.folder_id=a.artcl_idntfr)
        FROM doc_artcl a JOIN items i ON a.up_artcl_idntfr=i.id WHERE $4::boolean AND i.folder AND NOT i.nested AND a.doc_space_idntfr=$2
        AND a.del_grp_idntfr IS NULL AND ($3::boolean OR left(a.artcl_nm,1)<>'.') AND ${storageOwnedBy('a.storage_id', '$2')})
      SELECT i.*, (SELECT count(*)::int FROM doc_artcl child WHERE child.up_artcl_idntfr=i.id AND child.del_grp_idntfr IS NULL) AS "childCount"
      FROM items i LIMIT 2001`,
      [id, space, includeHidden, includeSubfolders],
    );
    if (rows.length > 2000)
      throw new HttpError(413, '팀 폴더 범위가 너무 큽니다.');
    return rows
      .map((row) => ({ ...row, hasChildren: !!row.childCount }))
      .sort(sortPaths);
  }
  const signature = (values: unknown[]) =>
    createHash('sha256').update(JSON.stringify(values)).digest('hex');
  let active = 0;
  async function handle(
    req: express.Request,
    res: express.Response,
    apply: boolean,
  ) {
    const actor = res.locals.user as Actor,
      id = z.uuid().safeParse(req.params.folderId);
    if (!id.success) throw new HttpError(400, '폴더를 확인하세요.');
    if (!actor.space_id)
      throw new HttpError(403, '팀 폴더 편집 권한이 필요합니다.');
    if (apply && !/^[a-f0-9]{64}$/.test(String(req.body?.token ?? '')))
      throw new HttpError(400, '변경 목록을 먼저 확인하세요.');
    const includeHidden =
      req.body?.includeHidden === undefined ? false : req.body.includeHidden;
    if (typeof includeHidden !== 'boolean')
      throw new HttpError(400, '숨김 항목 포함 여부를 확인하세요.');
    const includeSubfolders =
      req.body?.includeSubfolders === undefined
        ? true
        : req.body.includeSubfolders;
    if (typeof includeSubfolders !== 'boolean')
      throw new HttpError(400, '하위 폴더 포함 여부를 확인하세요.');
    const after = apply ? req.body?.after : undefined;
    if (after !== undefined && (typeof after !== 'string' || !after))
      throw new HttpError(400, '잘못된 동기화 진행 위치입니다.');
    const selection = req.body?.selection;
    const full = req.body?.full === true;
    const overwriteId = req.body?.overwriteId;
    if (
      overwriteId !== undefined &&
      (!z.uuid().safeParse(overwriteId) ||
        full ||
        after !== undefined ||
        includeHidden ||
        req.body?.deleteConfirmed ||
        (apply &&
          (req.body?.overwriteConfirmed !== true ||
            !Array.isArray(selection) ||
            selection.length !== 1)))
    ) {
      throw new HttpError(400, '덮어쓸 파일 한 개를 확인하세요.');
    }
    if (full && (!includeSubfolders || !selection || !apply))
      throw new HttpError(
        400,
        '전체 동기화에는 검토된 하위 항목 목록이 필요합니다.',
      );
    if (
      selection !== undefined &&
      !z
        .array(z.string().regex(/^[a-f0-9]{24}$/))
        .min(1)
        .max(2000)
        .safeParse(selection).success
    )
      throw new HttpError(400, '선택한 항목을 확인하세요.');
    if (active >= 2)
      throw new HttpError(
        429,
        '동기화 요청을 처리 중입니다. 잠시 후 다시 시도하세요.',
      );
    active++;
    // Opt-in streaming keeps old JSON clients compatible. A step is provisional
    // until the database transaction has committed and the result is sent.
    const streaming = apply && req.get('accept') === 'text/event-stream';
    const send = (event: object) => {
      if (streaming && !res.destroyed && !res.writableEnded)
        res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    const step = (
      phase: string,
      index?: number,
      total?: number,
      path?: string,
    ) => send({ type: 'progress', phase, index, total, path });
    const staged: StoredObject[] = [];
    try {
      const folderId = id.data,
        session = sessionHash(req);
      await folder(settings.db, folderId, actor.space_id);
      const link = await policy(settings.db, folderId, actor, session);
      const secret = openSecret(
        settings.serverEnv ?? process.env,
        JSON.stringify([
          'personal-svn',
          actor.id,
          link.id,
          link.address,
          link.username,
        ]),
        link.sealed_password,
      );
      const repo = source(
        link.address,
        link.directory,
        link.username,
        z.string().parse(secret),
      );
      const visible = (item: { path: string; folder: boolean }) =>
        (includeHidden || !hiddenPath(item.path)) &&
        (includeSubfolders || (!item.folder && !item.path.includes('/')));
      const list = async () =>
        (await repo.list(includeHidden, includeSubfolders))
          .filter(visible)
          .sort(sortPaths);
      if (streaming) {
        res.set({
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'private, no-store, no-transform',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        step('checking');
      }
      const remote = await list(),
        local = await localItems(
          settings.db,
          folderId,
          actor.space_id,
          includeHidden,
          includeSubfolders,
        );
      const key = (p: typeof link, items: Local[], cursor = after) =>
        signature([
          folderId,
          includeHidden,
          includeSubfolders,
          p.id,
          p.directory,
          p.create,
          p.update,
          p.delete,
          p.baseline,
          ...(overwriteId ? [overwriteId] : []),
          remote,
          items,
          ...(cursor === undefined ? [] : [cursor, selection ?? null, full]),
        ]);
      const token = key(link, local),
        planned = pullChoices(
          planPull(
            remote,
            local,
            (link.baseline as Base[]).filter(visible),
            link,
          ),
          remote,
          local,
        );
      const changes: typeof planned = overwriteId
        ? fileUpdates(
            planned,
            remote,
            local,
            link.baseline,
            link.update,
            link.id,
            link.directory,
          ).filter((c) => c.id === overwriteId)
        : planned;
      if (overwriteId && changes.length !== 1)
        throw new HttpError(
          409,
          '파일이나 SVN 변경 상태가 달라졌습니다. 다시 확인하세요.',
        );
      // For full sync, only the signed remaining selection may advance. Never
      // add newly eligible paths not covered by the original confirmation.
      const chosen = selection ? new Set<string>(selection) : null;
      const eligible = changes.filter(
        (c) =>
          (!c.reason || (full && c.afterChildren)) &&
          (full || after === undefined || c.path > after) &&
          (!chosen || chosen.has(c.choice)),
      );
      if (full) {
        // Ordinary writes keep parent-first ordering. Removals run bottom up.
        eligible.sort((a, b) =>
          a.action === 'delete' && b.action === 'delete'
            ? b.path.split('/').length - a.path.split('/').length ||
              sortPaths(a, b)
            : Number(a.action === 'delete') - Number(b.action === 'delete') ||
              sortPaths(a, b),
        );
        const removals = new Set(
          eligible.filter((c) => c.action === 'delete').map((c) => c.path),
        );
        if (
          eligible.some(
            (c) =>
              c.afterChildren &&
              local.some(
                (item) =>
                  parent(item.path) === c.path && !removals.has(item.path),
              ),
          )
        )
          throw new HttpError(
            409,
            '하위 항목을 모두 검토해야 상위 폴더를 이동할 수 있습니다.',
          );
      }
      if (apply && chosen) {
        if (
          !after &&
          (eligible.length !== chosen.size || chosen.size !== selection.length)
        )
          throw new HttpError(
            409,
            '선택한 항목이 변경됐습니다. 새로고침 후 검토하세요.',
          );
        if (
          eligible.some((c) => c.action === 'delete') &&
          req.body?.deleteConfirmed !== true
        )
          throw new HttpError(400, '휴지통으로 이동할 항목을 확인하세요.');
        const available = new Set(
          local.filter((i) => i.folder).map((i) => i.path),
        );
        for (const c of eligible) {
          if (
            c.action === 'create' &&
            parent(c.path) &&
            !available.has(parent(c.path))
          )
            throw new HttpError(400, '새 항목의 상위 폴더를 함께 선택하세요.');
          if (c.action === 'create' && c.folder) available.add(c.path);
        }
      }
      const batch: Change[] = [];
      let bytes = 0;
      for (const item of eligible) {
        if (batch.length === 50 || bytes + item.size > maxBatchBytes) break;
        batch.push(item);
        bytes += item.size;
      }
      if (
        key(await policy(settings.db, folderId, actor, session), local) !==
        token
      )
        throw new HttpError(
          409,
          '연결 설정이 변경되었습니다. 다시 확인하세요.',
        );
      if (!apply) {
        res.json({
          token,
          items: remote
            .filter((r) => !overwriteId || r.path === changes[0].path)
            .map(({ path, folder, size }) => ({
              path,
              folder,
              size,
            })),
          changes,
          batch: batch.map((c) => c.path),
        });
        return;
      }
      if (token !== req.body.token)
        throw new HttpError(409, '변경 목록이 달라졌습니다. 다시 확인하세요.');
      const src = byPath(remote),
        buffers = new Map<string, Buffer>();
      const files = batch.filter((c) => c.action !== 'delete' && !c.folder);
      for (const [index, c] of files.entries()) {
        step('reading', index + 1, files.length, c.path);
        buffers.set(c.path, await repo.read(src.get(c.path)!));
      }
      step('verifying');
      if (signature([await list()]) !== signature([remote]))
        throw new HttpError(409, 'SVN이 변경되었습니다. 다시 확인하세요.');
      const next = await transaction(settings.db, async (client) => {
        await lockSpace(client, actor.space_id);
        const root = await folder(client, folderId, actor.space_id, true);
        await requireStorageWrite(client, root.storage_id, actor.space_id);
        const current = await policy(client, folderId, actor, session, true),
          fresh = await localItems(
            client,
            folderId,
            actor.space_id,
            includeHidden,
            includeSubfolders,
          );
        if (key(current, fresh) !== token)
          throw new HttpError(
            409,
            '폴더 또는 권한이 변경되었습니다. 다시 확인하세요.',
          );
        const dest = byPath(fresh),
          baseline = byPath<Base>(current.baseline);
        for (const [index, c] of batch.entries()) {
          step(
            c.action === 'delete' ? 'trashing' : 'saving',
            index + 1,
            batch.length,
            c.path,
          );
          const prefix = parent(c.path),
            parentId = prefix ? dest.get(prefix)?.id : folderId;
          if (!parentId)
            throw new HttpError(409, '상위 폴더를 다시 확인하세요.');
          const name = c.path.slice(prefix ? prefix.length + 1 : 0),
            existing = dest.get(c.path);
          if (c.action === 'delete') {
            if (
              c.folder &&
              (
                await client.query(
                  'SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL LIMIT 1',
                  [existing!.id],
                )
              ).rowCount
            )
              throw new HttpError(
                409,
                '하위 항목이 남아 있어 폴더를 이동하지 않았습니다.',
              );
            await changeEntry(client, actor, existing!.id, 'trash', {
              expectedParent: parentId,
              expectedName: name,
            });
            baseline.delete(c.path);
            continue;
          }
          const file = await writeEntry(
            client,
            settings,
            actor,
            parentId,
            name,
            c.folder ? null : buffers.get(c.path)!,
            (storageId, key) => staged.push({ storageId, key }),
            existing
              ? { id: existing.id, revision: existing.revision }
              : undefined,
            undefined,
            false,
            true,
          );
          dest.set(c.path, {
            id: file.id,
            path: c.path,
            folder: c.folder,
            revision: 0,
            hash: file.sha256,
            nested: false,
            hasChildren: false,
          });
          baseline.set(c.path, {
            path: c.path,
            id: file.id,
            folder: c.folder,
            hash: file.sha256,
            etag: src.get(c.path)!.etag,
          });
        }
        step('finalizing');
        await client.query(
          'UPDATE svn_folder_policy SET sync_baseline=$1 WHERE folder_id=$2',
          [JSON.stringify([...baseline.values()].sort(sortPaths)), folderId],
        );
        if (batch.length === eligible.length) return null;
        // Bind the next request to the exact post-commit state and the same SVN snapshot.
        const cursor = batch[batch.length - 1].path;
        const saved = await policy(client, folderId, actor, session);
        const remaining = await localItems(
          client,
          folderId,
          actor.space_id,
          includeHidden,
          includeSubfolders,
        );
        return { after: cursor, token: key(saved, remaining, cursor) };
      });
      if (streaming) {
        send({ type: 'result', applied: batch.length, next });
        res.end();
      } else res.json({ applied: batch.length, next });
    } catch (error) {
      for (const object of staged)
        await discardUncommittedObject(settings, object).catch(() =>
          console.warn('SVN 가져오기 임시 객체 정리 실패'),
        );
      if (streaming && res.headersSent) {
        send({
          type: 'error',
          error:
            error instanceof HttpError
              ? error.message
              : 'SVN 동기화에 실패했습니다. 연결 및 저장소 상태를 확인하세요.',
        });
        res.end();
        return;
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        'SVN 동기화에 실패했습니다. 연결 및 저장소 상태를 확인하세요.',
      );
    } finally {
      active--;
    }
  }
  router.post('/:folderId/preview', (req, res) => handle(req, res, false));
  router.post('/:folderId/apply', (req, res) => handle(req, res, true));
  return router;
}
