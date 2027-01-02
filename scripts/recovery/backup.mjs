import { mkdir, writeFile, rename, statfs } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { configuredStorage, legacyStorageId } from './storage.mjs';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  command,
  digestFile,
  metadata,
  pgEnv,
  tables,
  optionalTables,
  versionObjects,
} from './state.mjs';

process.umask(0o077);
if (!process.argv[2])
  throw new Error('Usage: backup.mjs NEW_PRIVATE_DIRECTORY');
const dir = resolve(process.argv[2]);
await mkdir(dir, { mode: 0o700 });
await mkdir(join(dir, 'objects'));
const e = process.env;
const db = new pg.Client({ connectionString: e.DATABASE_URL });
const stores = configuredStorage(e);
await db.connect();
try {
  await db.query('SELECT pg_advisory_lock_shared(73041, 16)');
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const {
    rows: [point],
  } = await db.query(
    'SELECT pg_export_snapshot() snapshot,transaction_timestamp() AS at,current_database() AS database',
  );
  const names = (
    await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")
  ).rows.map((r) => r.tablename);
  if (
    names.sort().join() !==
    [
      ...Object.keys(tables).filter(
        (name) =>
          !optionalTables.has(name) ||
          names.includes(name),
      ),
      'lgn_ssn',
      'mcp_acs_tkn',
      ...[
        'team_file_share','team_file_share_access','catalog_isbn_lookup',
        'connection_handoff', 'team_invite',
        'mcp_rfrsh_tkn_hstry',
        'mcp_upld_req',
        'mcp_download_request',
        'mcp_trash_cfm',
        'objt_del_wait',
        'gitlab_connection','gitlab_project','gitlab_project_label',
        'personal_item_label','personal_drive_connection',
        'personal_drive_oauth',
        'personal_svn_connection', 'personal_mail_connection', 'svn_folder_policy', 'google_svn_binding',
      ].filter((name) => names.includes(name)),
    ]
      .sort()
      .join()
  )
    throw new Error('Review public table coverage before backup');
  const state = await metadata(db);
  const scoped = Boolean(state.object_storage);
  const registry = scoped ? (await db.query('SELECT * FROM public.object_storage')).rows : [];
  const bindings = new Map(registry.map(row => [row.storage_id,row]));
  const { rows: files } = await db.query(`
    SELECT artcl_idntfr AS id,s3_objt_key AS key,file_sz::float8 AS size,
           ${scoped ? 'storage_id AS "storageId",' : ''}
           ${state.doc_artcl_ver ? 'file_sha256' : 'NULL'} AS sha256
    FROM public.doc_artcl WHERE s3_objt_key IS NOT NULL ORDER BY artcl_idntfr`);
  const versions = state.doc_artcl_ver ? await versionObjects(db, scoped) : [];
  if (e.CIBO_BACKUP_DISK_CHECK === 'true') {
    const { rows: [dbSize] } = await db.query('SELECT pg_database_size(current_database()) AS bytes');
    const objectBytes = [...files, ...versions].reduce((n, f) => n + Number(f.size ?? 64 * 1024 ** 2), 0);
    const disk = await statfs(dir);
    // Staged originals and encrypted output coexist until publication.
    if (disk.bavail * disk.bsize < 2 * (Number(dbSize.bytes) + objectBytes) + 256 * 1024 ** 2)
      throw new Error('Insufficient disk space to stage and encrypt backup');
  }
  await command(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--schema=public',
      // Never reactivate temporary connection grants or pending invitations.
      '--exclude-table-data=public.connection_handoff',
      '--exclude-table-data=public.team_invite',
      '--exclude-table-data=public.lgn_ssn',
      '--exclude-table-data=public.mcp_acs_tkn',
      '--exclude-table-data=public.team_file_share',
      '--exclude-table-data=public.team_file_share_access',
      '--exclude-table-data=public.catalog_isbn_lookup',
      '--exclude-table-data=public.mcp_rfrsh_tkn_hstry',
      '--exclude-table-data=public.mcp_upld_req',
      '--exclude-table-data=public.mcp_download_request',
      '--exclude-table-data=public.mcp_trash_cfm',
      '--exclude-table-data=public.objt_del_wait',
      '--exclude-table-data=public.gitlab_connection',
      '--exclude-table-data=public.gitlab_project',
      '--exclude-table-data=public.gitlab_project_label',
      '--exclude-table-data=public.personal_item_label',
      '--exclude-table-data=public.personal_drive_connection',
      '--exclude-table-data=public.personal_drive_oauth',
      '--exclude-table-data=public.personal_svn_connection',
      '--exclude-table-data=public.personal_mail_connection',
      '--exclude-table-data=public.svn_folder_policy',
      '--exclude-table-data=public.google_svn_binding',
      '--snapshot=' + point.snapshot,
      '--file',
      join(dir, 'database.dump'),
    ],
    pgEnv(e.DATABASE_URL),
  );
  await db.query('COMMIT');
  // Object keys are random, immutable and not deleted by normal trash/move.
  for (const f of [...files, ...versions]) {
    const directory = scoped ? join(dir, 'objects', String(f.storageId)) : join(dir, 'objects');
    if (scoped) await mkdir(directory, { recursive: true });
    const path = join(directory, f.key);
    const { s3, bucket } = scoped ? stores.fromRecord(bindings.get(f.storageId)) : stores.resolveStorage(legacyStorageId);
    const object = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: f.key }),
    );
    const received = createHash('sha256');
    await pipeline(
      object.Body,
      new Transform({
        transform(chunk, encoding, done) {
          received.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
    );
    const actual = await digestFile(path);
    if (
      received.digest('hex') !== actual.sha256 ||
      (f.sha256 != null && f.sha256 !== actual.sha256) ||
      (f.size !== null && f.size !== actual.size) ||
      actual.size !== object.ContentLength
    )
      throw new Error('Object integrity mismatch: ' + f.id);
    Object.assign(f, actual);
  }
  const manifest = {
    ...(scoped && { storageIds: [...bindings.keys()].sort((a,b)=>a-b) }),
    version: scoped ? 3 : state.doc_artcl_ver ? 2 : 1,
    ...(state.doc_artcl_ver && { versions }),
    at: point.at,
    database: point.database,
    state,
    files,
    dump: await digestFile(join(dir, 'database.dump')),
  };
  await writeFile(join(dir, 'manifest.tmp'), JSON.stringify(manifest, null, 2));
  await rename(join(dir, 'manifest.tmp'), join(dir, 'manifest.json'));
  console.log(
    JSON.stringify({
      backup: dir,
      files: files.length,
      versions: versions.length,
      bytes: [...files, ...versions].reduce((n, f) => n + f.size, 0),
      at: point.at,
    }),
  );
} finally {
  await db.end();
  stores.closeStorage();
}
