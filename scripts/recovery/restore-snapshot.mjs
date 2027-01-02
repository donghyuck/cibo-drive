import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  command,
  digest,
  digestFile,
  metadata,
  pgEnv,
  versionObjects,
} from './state.mjs';
import { legacyStorageId } from './storage.mjs';

function archivePath(directory, version, file) {
  assert.match(file.key, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  if (version < 3) return join(directory, 'objects', file.key);
  assert.ok(
    Number.isSafeInteger(file.storageId) && file.storageId > 0,
    'Invalid archive storage ID',
  );
  return join(directory, 'objects', String(file.storageId), file.key);
}

export async function loadArchive(directory) {
  const manifest = JSON.parse(
    await readFile(join(directory, 'manifest.json'), 'utf8'),
  );
  assert.ok([1, 2, 3].includes(manifest.version));
  assert.ok(Array.isArray(manifest.files));
  if (manifest.version >= 2) assert.ok(Array.isArray(manifest.versions));
  assert.deepEqual(
    await digestFile(join(directory, 'database.dump')),
    manifest.dump,
  );
  for (const f of [...manifest.files, ...(manifest.versions ?? [])]) {
    assert.deepEqual(
      await digestFile(archivePath(directory, manifest.version, f)),
      {
        size: f.size,
        sha256: f.sha256,
      },
    );
  }
  return manifest;
}

// Callers provision a disposable empty database and one empty bucket per binding.
export async function restoreSnapshot(dir, m, db, url, resolveStorage) {
  const scoped = m.version === 3;
  const objects = [...m.files, ...(m.versions ?? [])];
  const idOf = (f) => (scoped ? f.storageId : legacyStorageId);
  const { rows: tables } = await db.query(
    "SELECT tablename FROM pg_tables WHERE schemaname='public'",
  );
  assert.equal(tables.length, 0, 'Restore requires an empty database');
  if (m.state.team_drive_permission) {
    await db.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped') THEN
        CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
        RAISE EXCEPTION 'Invalid scoped database role';
      END IF;
      IF NOT pg_has_role(current_user,'cibo_drive_scoped','SET') THEN
        EXECUTE format('GRANT cibo_drive_scoped TO %I WITH SET TRUE',current_user);
      END IF;
    END $$`);
  }
  await command(
    'pg_restore',
    [
      '--dbname=' + pgEnv(url).PGDATABASE,
      '--single-transaction',
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-privileges',
      join(dir, 'database.dump'),
    ],
    pgEnv(url),
  );
  if (m.state.team_drive_permission) {
    await db.query('GRANT USAGE ON SCHEMA public TO cibo_drive_scoped; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cibo_drive_scoped; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cibo_drive_scoped; REVOKE INSERT, UPDATE, DELETE ON public.team_drive_permission FROM cibo_drive_scoped');
  }
  const restored = await metadata(db);
  assert.deepEqual(restored, m.state);
  assert.equal(
    (
      await db.query(
        'SELECT (SELECT count(*) FROM lgn_ssn)+(SELECT count(*) FROM mcp_acs_tkn) n',
      )
    ).rows[0].n,
    '0',
  );
  for (const table of ['connection_handoff', 'team_invite', 'personal_drive_connection', 'personal_drive_oauth', 'personal_svn_connection', 'google_svn_binding', 'personal_item_label','gitlab_connection','gitlab_project','gitlab_project_label']) {
    if ((await db.query('SELECT to_regclass($1) AS id', ['public.' + table])).rows[0].id)
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.' + table)).rows[0].n, 0);
  }
  const refs = await db.query(`
    SELECT artcl_idntfr AS id,s3_objt_key AS key${scoped ? ',storage_id AS "storageId"' : ''}
    FROM doc_artcl WHERE s3_objt_key IS NOT NULL ORDER BY artcl_idntfr`);
  assert.deepEqual(
    refs.rows,
    m.files.map(({ id, key, storageId }) =>
      scoped ? { id, key, storageId } : { id, key },
    ),
  );
  if (m.version >= 2)
    assert.deepEqual(await versionObjects(db, scoped), m.versions);

  const byStorage = new Map();
  if (scoped && m.storageIds) {
    const {rows} = await db.query('SELECT storage_id FROM object_storage ORDER BY storage_id');
    assert.deepEqual(m.storageIds, rows.map(row => row.storage_id));
    for (const id of m.storageIds) byStorage.set(id, []);
  }
  for (const f of objects) {
    const id = idOf(f);
    if (!byStorage.has(id)) byStorage.set(id, []);
    byStorage.get(id).push(f);
  }
  for (const [id, files] of byStorage) {
    const { s3, bucket } = resolveStorage(id);
    const before = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }),
    );
    assert.equal(
      before.Contents?.length ?? 0,
      0,
      'Restore requires an empty bucket',
    );
    for (const f of files) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: f.key,
          ContentLength: f.size,
          Body: createReadStream(archivePath(dir, m.version, f)),
        }),
      );
      const copy = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: f.key }),
      );
      assert.deepEqual(await digest(copy.Body), {
        size: f.size,
        sha256: f.sha256,
      });
    }
    const keys = [];
    let cursor;
    do {
      const list = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: cursor }),
      );
      keys.push(...(list.Contents ?? []).map((x) => x.Key));
      cursor = list.NextContinuationToken;
    } while (cursor);
    assert.deepEqual(keys.sort(), files.map((f) => f.key).sort());
  }
  return restored;
}
