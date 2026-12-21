import { requireRootPermission } from './root-access.js';
import { objectIdentity, storageOwnedBy } from './object-storage.js';
import { Router } from 'express';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { HttpError, lockSpace, transaction } from './drive-db.js';

type Entry = {
  id: string;
  batch: string;
  name: string;
  trashed: string;
  storage_id: number;
  key: string | null;
  size: string | null;
};
type ObjectRow = { storage_id: number; key: string; size: string | null };

async function backupCoverage(
  directory: string | undefined,
  files: ObjectRow[],
  versions: ObjectRow[],
) {
  const keys = new Set<string>();
  let archives = 0,
    unknown = 0;
  if (directory) {
    const read = async (path: string) => {
      try {
        return JSON.parse(
          await readFile(join(directory, 'status', path), 'utf8'),
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    };
    const inventory = await read('archives.json');
    for (const { name } of inventory?.files ?? []) {
      if (!/^cibo-\d{8}T\d{6}Z\.tar\.gz\.age$/.test(name)) continue;
      const index = await read('coverage/' + name + '.json');
      if (!index) {
        unknown++;
        continue;
      }
      archives++;
      for (const item of index) {
        // Existing coverage files are arrays of bare keys from the legacy OCI bucket.
        keys.add(typeof item === 'string' ? objectIdentity(1, item) : objectIdentity(item.storageId, item.key));
      }
    }
  }
  return {
    archives,
    unknown,
    currentIncluded: files.filter(o => keys.has(objectIdentity(o.storage_id, o.key))).length,
    versionsIncluded: versions.filter(o => keys.has(objectIdentity(o.storage_id, o.key))).length,
  };
}

export function purgeRoutes(
  db: pg.Pool,
  directory: string | undefined,
  invalidate: (keys: string[]) => void,
) {
  const router = Router();
  const secret = randomBytes(32);
  for (const action of ['preview', 'confirm'] as const) {
    router.post('/' + action, async (req, res) => {
      const user = res.locals.user;
      const { scope, id, token } = req.body ?? {};
      if (!(
        (scope === 'all' && id === undefined) ||
        (scope === 'selected' &&
          typeof id === 'string' &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
      ))
        throw new HttpError(400, '삭제 대상을 선택하세요.');
      const result = await transaction(db, async (client) => {
        await lockSpace(client, user.space_id);
        const grant = await client.query(
          `SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
          WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'
          AND (m.team_role_cd='admin' OR m.trash_purge_yn) FOR SHARE OF m,a`,
          [user.id, user.space_id],
        );
        if (!grant.rowCount)
          throw new HttpError(
            403,
            '이 공간의 휴지통 비우기 권한이 필요합니다.',
          );
        const { rows: entries } = await client.query<Entry>(
          `SELECT artcl_idntfr id,del_grp_idntfr batch,
          artcl_nm name,del_dt::text trashed,storage_id,s3_objt_key key,file_sz size FROM doc_artcl
          WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NOT NULL AND up_artcl_idntfr IS NOT NULL
          AND ${storageOwnedBy('doc_artcl.storage_id', '$1')}
          AND ($2::uuid IS NULL OR del_grp_idntfr=$2) ORDER BY artcl_idntfr FOR UPDATE`,
          [user.space_id, id ?? null],
        );
        for (const storageId of new Set(entries.map(e=>e.storage_id)))
          await requireRootPermission(client,user,storageId,'purge');
        const ids = entries.map((e) => e.id);
        if (!ids.length)
          throw new HttpError(409, '휴지통 항목이 바뀌었습니다.');
        const children = await client.query(
          'SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=ANY($1::uuid[]) AND NOT (artcl_idntfr=ANY($1::uuid[])) LIMIT 1',
          [ids],
        );
        if (children.rowCount)
          throw new HttpError(
            409,
            '따로 휴지통에 넣은 하위 항목이 있습니다. 해당 항목을 먼저 처리하세요.',
          );
        const { rows: versions } = await client.query<ObjectRow & { owned: boolean }>(
          `SELECT storage_id,s3_objt_key key,file_sz size,${storageOwnedBy('doc_artcl_ver.storage_id', '$2')} AS owned
           FROM doc_artcl_ver WHERE artcl_idntfr=ANY($1::uuid[]) ORDER BY storage_id,s3_objt_key FOR UPDATE`,
          [ids, user.space_id],
        );
        if (versions.some(version => !version.owned))
          throw new HttpError(404, '보관 중인 버전을 찾을 수 없습니다.');
        const files = entries.filter(
          (e): e is Entry & { key: string } => e.key !== null,
        );
        const objects = [...files, ...versions];
        const coverage = await backupCoverage(directory, files, versions);
        const path =
          scope === 'selected'
            ? (
                await client.query(
                  `WITH RECURSIVE ancestors AS (
            SELECT artcl_nm,up_artcl_idntfr,0 depth FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2
            UNION ALL SELECT p.artcl_nm,p.up_artcl_idntfr,depth+1 FROM ancestors
            JOIN doc_artcl p ON p.artcl_idntfr=ancestors.up_artcl_idntfr AND p.doc_space_idntfr=$1)
            SELECT artcl_nm FROM ancestors ORDER BY depth DESC`,
                  [user.space_id, id],
                )
              ).rows.map((row) => row.artcl_nm)
            : null;
        const links = await client.query(
          'SELECT folder_id FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) ORDER BY folder_id FOR UPDATE',
          [user.space_id,ids],
        );
        const preview = {
          svnConnections: links.rows.length,
          path,
          folders: entries.length - files.length,
          files: files.length,
          versions: versions.length,
          bytes: objects.reduce((n, o) => n + Number(o.size ?? 0), 0),
          unknownSizes: objects.filter((o) => o.size === null).length,
          coverage,
        };
        const signature = createHmac('sha256', secret)
          .update(
            JSON.stringify([
              user.id,
              user.space_id,
              scope,
              id,
              path,
              entries,
              links.rows,
              versions,
              coverage,
            ]),
          )
          .digest('hex');
        if (action === 'preview') return { ...preview, token: signature };
        if (token !== signature)
          throw new HttpError(
            409,
            '삭제 대상 또는 백업 상태가 바뀌었습니다. 다시 확인하세요.',
          );
        await client.query(
          'INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) SELECT id,key,now() FROM unnest($1::integer[],$2::text[]) AS o(id,key) ON CONFLICT DO NOTHING',
          [objects.map((o) => o.storage_id), objects.map((o) => o.key)],
        );
        await client.query(
          'DELETE FROM doc_artcl_ver WHERE artcl_idntfr=ANY($1::uuid[])',
          [ids],
        );
        await client.query(
          'DELETE FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2::uuid[])',
          [user.space_id, ids],
        );
        await client.query(
          "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) SELECT $1,'entry.purge',unnest($2::uuid[])",
          [user.id, entries.filter((e) => e.id === e.batch).map((e) => e.id)],
        );
        return { keys: objects.map((o) => objectIdentity(o.storage_id, o.key)) };
      });
      if ('keys' in result && result.keys) {
        invalidate(result.keys);
        res.json({ queued: result.keys.length });
      } else res.json(result);
    });
  }
  return router;
}
