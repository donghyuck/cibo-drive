import assert from 'node:assert/strict';
// Restore only into containers created by this process. No source credentials required.
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { command } from './state.mjs';
import { loadArchive, restoreSnapshot } from './restore-snapshot.mjs';
import { migrateFixture, launchRust } from '../native/fixture.mjs';
import { verifyApp } from './verify-app.mjs';

process.umask(0o077);
if (!process.argv[2]) throw new Error('Usage: rehearse.mjs BACKUP_DIRECTORY');
const dir = resolve(process.argv[2]),
  m = await loadArchive(dir);
const versions = m.versions ?? [];
const objects = [...m.files, ...versions];
const run = 'cibo-restore-' + randomUUID().slice(0, 12),
  bucket = 'cibo-restore',
  ids = [];
const pgPassword = randomBytes(32).toString('hex'),
  appPassword = randomBytes(32).toString('hex'),
  access = randomUUID(),
  secret = randomBytes(32).toString('hex');
let db, admin, s3;
async function launch(image, port, env, args = []) {
  const id = await command(
    'docker',
    [
      'run',
      '-d',
      '--network',
      run,
      '-p',
      '127.0.0.1::' + port,
      ...Object.keys(env).flatMap((k) => ['-e', k]),
      image,
      ...args,
    ],
    { ...process.env, ...env },
  );
  ids.push(id);
  const addr = await command('docker', ['port', id, port + '/tcp']);
  assert.match(addr, /^127\.0\.0\.1:\d+$/);
  return addr;
}
async function waitReady(check) {
  for (let n = 0; n < 45; n++) {
    try {
      return await check();
    } catch (e) {
      if (n === 44) throw e;
      await delay(1000);
    }
  }
}
await command('docker', ['network', 'create', run]);
try {
  const addr = await launch(
    'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
    5432,
    { POSTGRES_PASSWORD: pgPassword },
  );
  const endpoint =
    'http://' +
    (await launch(
      'chrislusf/seaweedfs@sha256:7ca46aeae2f223b37e5d91593c17ab37738eec6df6ab69b48a0487f7643342b9',
      8333,
      {
        AWS_ACCESS_KEY_ID: access,
        AWS_SECRET_ACCESS_KEY: secret,
        S3_BUCKET: bucket,
      },
      ['mini', '-dir=/data'],
    ));
  s3 = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: access, secretAccessKey: secret },
  });
  admin = new pg.Pool({
    connectionString:
      'postgresql://postgres:' + pgPassword + '@' + addr + '/postgres',
  });
  await waitReady(() => admin.query('SELECT 1'));
  await waitReady(() => s3.send(new HeadBucketCommand({ Bucket: bucket })));
  await admin.query("CREATE ROLE cibo LOGIN PASSWORD '" + appPassword + "'");
  await admin.query('CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS');
  await admin.query('GRANT cibo_drive_scoped TO cibo');
  await admin.query('CREATE DATABASE cibo OWNER cibo');
  const url = 'postgresql://cibo:' + appPassword + '@' + addr + '/cibo';
  const resolveStorage = id => ({ s3, bucket: id === 1 ? bucket : bucket + '-' + id });
  for (const id of new Set(m.storageIds ?? objects.map(f => m.version === 3 ? f.storageId : 1))) {
    assert.ok(Number.isSafeInteger(id) && id > 0);
    if (id !== 1) await s3.send(new CreateBucketCommand({Bucket: resolveStorage(id).bucket}));
  }
  db = new pg.Pool({ connectionString: url, max:1 });
  const restored = await restoreSnapshot(dir, m, db, url, resolveStorage);
  const schema = 'bench_' + randomUUID().replaceAll('-', '');
  await db.query('ALTER SCHEMA public RENAME TO ' + schema);
  await db.end();
  db = new pg.Pool({connectionString:url, options:'-c search_path=' + schema});
  await migrateFixture(url, schema);
  const ids = new Set([1, ...(m.storageIds ?? objects.map(f => m.version === 3 ? f.storageId : 1))]);
  const stores = new Map([...ids].map(id => [id, {endpoint,region:'us-east-1',
    bucket:resolveStorage(id).bucket,access,secret}]));
  const api = await launchRust({url,schema,stores,recovery:true});
  let checks;
  try { checks = await verifyApp(db, api.base, m); }
  finally { await api.stop(); }
  const report = {
    snapshot: m.at,
    verifiedAt: new Date().toISOString(),
    files: m.files.length,
    versions: versions.length,
    bytes: objects.reduce((n, f) => n + f.size, 0),
    tableCounts: Object.fromEntries(
      Object.entries(restored).map(([k, v]) => [k, v.count]),
    ),
    checks,
  };
  await writeFile(join(dir, 'verified.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  try {
    await db?.end();
    await admin?.end();
    s3?.destroy();
  } finally {
    for (const id of ids.reverse()) await command('docker', ['rm', '-fv', id]);
    await command('docker', ['network', 'rm', run]);
  }
}
