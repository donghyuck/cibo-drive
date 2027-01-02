// Run on disposable local PostgreSQL/S3 services with CREATE DATABASE and bucket permissions.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdtemp,
  readFile,
  readdir,
  mkdir,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import express from 'express';
import { chromium } from 'playwright-core';
import {
  CreateBucketCommand,
  GetObjectCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { migrate } from '../src/database.ts';
import { driveRouter } from '../src/drive.ts';
import { disposeReplacedObject } from '../src/drive-create.ts';
import { objectStorage } from '../src/object-storage.ts';
import { loadArchive, restoreSnapshot } from '../../../scripts/recovery/restore-snapshot.mjs';
import { verifyApp } from './verify-app.mjs';
import { command } from '../../../scripts/recovery/state.mjs';
import { credentialContext, sealSecret } from '../../../scripts/recovery/storage.mjs';

test('existing file links and retained versions survive storage migration and all archive layouts', async (t) => {
  const env = process.env;
  const adminURL = new URL(env.DATABASE_URL);
  const endpoint = new URL(env.S3_ENDPOINT);
  assert.ok(
    [adminURL, endpoint].every((u) =>
      ['localhost', '127.0.0.1'].includes(u.hostname),
    ),
  );
  const admin = new pg.Pool({ connectionString: adminURL.href });
  const prefix = 'compat' + randomUUID().replaceAll('-', '').slice(0, 12);
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const bindings = objectStorage(env);
  const { s3 } = bindings;
  const databases = [],
    buckets = [];
  async function database(label) {
    const name = prefix + label;
    await admin.query('CREATE DATABASE ' + name);
    const url = new URL('/' + name, adminURL).href;
    const db = new pg.Pool({ connectionString: url });
    databases.push({ db, name });
    return { db, url };
  }
  async function bucket(label) {
    const name = prefix + '-' + label;
    await s3.send(new CreateBucketCommand({ Bucket: name }));
    buckets.push(name);
    return name;
  }
  t.after(async () => {
    for (const { db, name } of databases) {
      await db.end();
      await admin.query('DROP DATABASE ' + name);
    }
    await admin.end();
    for (const Bucket of buckets) {
      const list = await s3.send(new ListObjectsV2Command({ Bucket }));
      for (const { Key } of list.Contents ?? [])
        await s3.send(new DeleteObjectCommand({ Bucket, Key }));
      await s3.send(new DeleteBucketCommand({ Bucket }));
    }
    bindings.closeStorage();
    await rm(directory, { recursive: true, force: true });
  });
  const src = await database('source');
  const bucketA = await bucket('legacy'),
    bucketB = await bucket('secondary');
  const sourceEnv = { ...env, DATABASE_URL: src.url, S3_BUCKET: bucketA,
    CIBO_STORAGE_MASTER_KEY: createHash('sha256').update(randomUUID()).digest('hex') };
  const sqlDir = new URL('../migrations/', import.meta.url);
  const migrations = (await readdir(sqlDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  async function apply(from, to) {
    for (const file of migrations.slice(from - 1, to))
      await src.db.query(await readFile(new URL(file, sqlDir), 'utf8'));
  }
  const key = randomUUID(),
    oldKey = randomUUID(),
    fileA = randomUUID(),
    fileB = randomUUID();
  const user = randomUUID();
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const current = 'Original OCI evidence.',
    historical = 'Earlier OCI evidence.';
  async function put(Bucket, Key, Body) {
    await s3.send(new PutObjectCommand({ Bucket, Key, Body }));
  }
  await apply(1, 15);
  const root = (
    await src.db.query(
      'SELECT artcl_idntfr id FROM doc_artcl WHERE up_artcl_idntfr IS NULL',
    )
  ).rows[0].id;
  await src.db.query(
    "INSERT INTO user_acnt VALUES ($1,'https://accounts.google.com','restore-test','fixture@example.com','active','admin')",
    [user],
  );
  await src.db.query('INSERT INTO doc_space_acs_authrt VALUES ($1,1)', [user]);
  async function seedFile(id, name, bytes, storage) {
    await src.db.query(
      `INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,file_sz,file_sha256
        ${storage ? ',storage_id' : ''}) VALUES ($1,1,$2,$3,$4,$5,$6${storage ? ',$7' : ''})`,
      [
        id,
        root,
        name,
        key,
        Buffer.byteLength(bytes),
        hash(bytes),
        ...(storage ? [storage] : []),
      ],
    );
    await src.db.query(
      "INSERT INTO doc_artcl_txt(artcl_idntfr,prcs_stts_cd,src_sctn_list) VALUES ($1,'ready',$2)",
      [id, JSON.stringify([{ unit: 'line', start: 1, end: 1, text: bytes }])],
    );
  }
  await seedFile(fileA, 'Legacy.md', current);
  await put(bucketA, key, current);
  const snapshots = [];
  async function backup(version) {
    const dir = join(directory, 'v' + version);
    if (version < 3) {
      await command(
        process.execPath,
        ['scripts/recovery/backup.mjs', dir],
        sourceEnv,
      );
    } else {
      const archives = join(directory, 'scheduled');
      const keyPath = join(directory, 'identity');
      const recipients = join(directory, 'recipients');
      await command('age-keygen', ['-o', keyPath]);
      await writeFile(
        recipients,
        (await command('age-keygen', ['-y', keyPath])) + '\n',
      );
      await command(
        'bash',
        ['scripts/recovery/run-scheduled-backup.sh', '-', archives, recipients],
        {
          ...sourceEnv,
          CIBO_BACKUP_BUCKET: '',
          S3_SECRET_ACCESS_KEY: 'wrong-environment-key',
          CIBO_BACKUP_COVERAGE_DIR: join(directory, 'published-coverage'),
        },
      );
      const names = (await readdir(archives)).filter((n) =>
        n.endsWith('.tar.gz.age'),
      );
      assert.equal(names.length, 1);
      const coverage = JSON.parse(
        await readFile(
          join(directory, 'published-coverage', names[0] + '.json'),
          'utf8',
        ),
      );
      assert.deepEqual(
        coverage.map((x) => [x.storageId, x.key]).sort(),
        [
          [1, key],
          [1, oldKey],
          [2, key],
          [2, oldKey],
        ].sort(),
      );
      const tar = join(directory, 'snapshot.tar.gz');
      await command('age', [
        '-d',
        '-i',
        keyPath,
        '-o',
        tar,
        join(archives, names[0]),
      ]);
      await mkdir(dir);
      await command('tar', ['-xzf', tar, '-C', dir]);
    }
    const m = await loadArchive(dir);
    assert.equal(m.version, version);
    snapshots.push({ dir, m });
  }
  await backup(1);
  await apply(16, 19);
  await put(bucketA, oldKey, historical);
  await src.db.query('UPDATE doc_artcl SET cn_ver_no=1 WHERE artcl_idntfr=$1', [
    fileA,
  ]);
  await src.db.query(
    'INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,s3_objt_key,file_sz,file_sha256) VALUES ($1,0,$2,$3,$4)',
    [fileA, oldKey, historical.length, hash(historical)],
  );
  await src.db.query('INSERT INTO objt_del_wait(s3_objt_key) VALUES ($1)', [
    randomUUID(),
  ]);
  await src.db.query(
    'UPDATE doc_artcl_txt SET srch_sctn_list=src_sctn_list WHERE artcl_idntfr=$1',
    [fileA],
  );
  await src.db.query(
    "UPDATE doc_artcl_txt SET idx_mdl_nm='text-embedding-3-small@1536',idx_stts_cd='ready' WHERE artcl_idntfr=$1",
    [fileA],
  );
  await src.db.query(
    'INSERT INTO doc_sctn_idx VALUES ($1,0,array_fill(0.25::real,ARRAY[1536]))',
    [fileA],
  );
  await backup(2);
  await apply(20, 28);
  const legacyLink =
    '/?file=' +
    fileA +
    '&segment=0&offset=0&length=' +
    current.length +
    '&revision=1&read=1';
  await Promise.all([migrate(src.db), migrate(src.db)]);
  assert.equal(
    (await src.db.query('SELECT storage_id FROM objt_del_wait')).rows[0]
      .storage_id,
    1,
  );
  await src.db.query(
    "INSERT INTO object_storage(display_name, team_managed) VALUES ('Second test bucket', true)",
  );
  for (const [storageId, bucket] of [[1, bucketA], [2, bucketB]]) {
    const binding = {
      storage_id: storageId,
      region: env.S3_REGION || 'us-east-1',
      endpoint: env.S3_ENDPOINT,
      bucket,
    };
    const sealed = sealSecret(sourceEnv, credentialContext(binding), {
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    });
    await src.db.query(
      'UPDATE object_storage SET region=$1,endpoint=$2,bucket=$3,sealed_credentials=$4 WHERE storage_id=$5',
      [binding.region, binding.endpoint, binding.bucket, sealed, storageId],
    );
  }
  await src.db.query("UPDATE object_storage SET connection_state='active' WHERE storage_id=2");
  await src.db.query("INSERT INTO object_storage(display_name,connection_state) VALUES('Empty root','active')");
  const emptyRoot=randomUUID();
  await src.db.query("INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,storage_id,artcl_nm) VALUES($1,1,3,'Empty root')",[emptyRoot]);
  const secondary = 'Other bucket. Same key.';
  await put(bucketB, key, secondary);
  await seedFile(fileB, 'Other.md', secondary, 2);
  await put(bucketB, oldKey, 'Other history.');
  await src.db.query(
    'INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,s3_objt_key,file_sz,file_sha256,storage_id) VALUES ($1,0,$2,$3,$4,2)',
    [fileB, oldKey, 14, hash('Other history.')],
  );
  await src.db.query('UPDATE doc_artcl SET cn_ver_no=1 WHERE artcl_idntfr=$1', [
    fileB,
  ]);
  await src.db.query(
    `INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name,recent_uploads)
     VALUES($1,$2,'onedrive','fixture-only','private-root','Private folder',$3)`,
    [randomUUID(), user, JSON.stringify([{
      root_id:'private-root', item_id:'fixture-private-file', folded_name:'private file name', uploaded_at:new Date().toISOString(),
    }])],
  );
  await src.db.query(
    "INSERT INTO personal_drive_oauth VALUES($1,$2,'fixture-session','fixture-verifier',now()+interval '10 minutes')",
    [hash('fixture state'), user],
  );
  await src.db.query('UPDATE doc_space_acs_authrt SET root_acl_enabled=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=1',[user]);
  await src.db.query('INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete) VALUES($1,1,1,true,true,true,true),($1,1,2,true,true,true,true),($1,1,3,true,false,false,false)',[user]);
  await backup(3);

  for (const { dir, m } of snapshots) {
    const restored = await database('restored' + m.version);
    const targets = new Map([[1, await bucket('v' + m.version + '-a')]]);
    if (m.version === 3) {
      assert.deepEqual(m.storageIds,[1,2,3]);
      targets.set(2, await bucket('v3-b'));
      targets.set(3, await bucket('v3-empty'));
    }
    const resolveStorage = (id) => {
      assert.ok(targets.has(id));
      return { s3, bucket: targets.get(id) };
    };
    await restoreSnapshot(dir, m, restored.db, restored.url, resolveStorage);
    await migrate(restored.db);
    const {rows:grants}=await restored.db.query('SELECT storage_id,can_read,can_create,can_update,can_delete FROM team_drive_permission ORDER BY storage_id');
    assert.deepEqual(grants,m.version===3?[{storage_id:1,can_read:true,can_create:true,can_update:true,can_delete:true},{storage_id:2,can_read:true,can_create:true,can_update:true,can_delete:true},{storage_id:3,can_read:true,can_create:false,can_update:false,can_delete:false}]:[]);
    assert.equal((await restored.db.query('SELECT root_acl_enabled FROM doc_space_acs_authrt WHERE acnt_idntfr=$1',[user])).rows[0].root_acl_enabled,m.version===3);
    assert.deepEqual(
      (await restored.db.query('SELECT (SELECT count(*)::int FROM personal_drive_connection) AS connections, (SELECT count(*)::int FROM personal_drive_oauth) AS pending')).rows,
      [{ connections: 0, pending: 0 }],
    );
    assert.deepEqual(
      (await restored.db.query(
        'SELECT storage_id, team_managed FROM object_storage WHERE storage_id IN (1,2) ORDER BY storage_id',
      )).rows,
      m.version === 3
        ? [{ storage_id: 1, team_managed: false }, { storage_id: 2, team_managed: true }]
        : [{ storage_id: 1, team_managed: false }],
    );
    if (m.version === 2) {
      const tokenId = (await restored.db.query(
        "INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256) VALUES($1,1,'legacy OCI upload',$2) RETURNING tkn_idntfr",
        [user,hash('legacy upload test')],
      )).rows[0].tkn_idntfr;
      const legacyTicket = await restored.db.query(
        `INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256)
         VALUES($1,$2,$3,'legacy.txt',3,$4) RETURNING storage_id,write_generation`,
        [hash('legacy ticket test'),tokenId,root,hash('OCI')],
      );
      assert.deepEqual(legacyTicket.rows,[{storage_id:1,write_generation:0}]);
      await restored.db.query('DELETE FROM mcp_acs_tkn WHERE tkn_idntfr=$1',[tokenId]);
    }

    assert.deepEqual(
      (
        await restored.db.query(
          'SELECT storage_id,up_artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1',
          [fileA],
        )
      ).rows,
      [{ storage_id: 1, up_artcl_idntfr: root }],
    );
    const recoveryEnv = {...env, S3_BUCKET:targets.get(1), CIBO_STORAGE_BINDING_MODE:'recovery'};
    for (const [id,bucket] of targets) {
      if(id===1) continue;
      for(const suffix of ['REGION','ENDPOINT','ACCESS_KEY_ID','SECRET_ACCESS_KEY'])
        recoveryEnv['CIBO_STORAGE_'+id+'_S3_'+suffix]=env['S3_'+suffix];
      recoveryEnv['CIBO_STORAGE_'+id+'_S3_BUCKET']=bucket;
    }
    const recoveredStorage=objectStorage(recoveryEnv,restored.db);
    t.after(()=>recoveredStorage.closeStorage());
    const verified = await verifyApp(
      restored.db,
      s3,
      targets.get(1),
      m,
      recoveredStorage.resolveStorage,
    );
    assert.equal(verified.webDownloads, m.files.length);
    if (m.version >= 2) {
      assert.equal(
        (
          await restored.db.query(
            'SELECT storage_id FROM doc_artcl_ver WHERE artcl_idntfr=$1',
            [fileA],
          )
        ).rows[0].storage_id,
        1,
      );
      const vectors = await restored.db.query(
        'SELECT emb_vctr FROM doc_sctn_idx WHERE artcl_idntfr=$1',
        [fileA],
      );
      assert.deepEqual(vectors.rows[0].emb_vctr, Array(1536).fill(0.25));
      await verifyLinksAndHistory(
        restored.db,
        recoveredStorage,
        m.version,
      );
    }
    if(m.version===3){
      const original=await s3.send(new GetObjectCommand({Bucket:bucketB,Key:key}));
      assert.equal(await original.Body.transformToString(),secondary);
    }
    t.diagnostic(
      'manifest v' +
        m.version +
        ': ' +
        m.files.length +
        ' originals, ' +
        (m.versions?.length ?? 0) +
        ' versions verified',
    );
  }

  async function verifyLinksAndHistory(db, storage, version) {
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        backupDirectory: directory,
        clientId: 'fixture',
        masterSubject: '',
        verify: async () => {
          throw Error('Offline test');
        },
      }),
    );
    app.use(express.static('apps/web/out'));
    const cookie = randomUUID();
    await db.query(
      "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt) VALUES ($1,$2,now()+interval '1 hour')",
      [hash(cookie), user],
    );
    const req = (path, data) =>
      fetch(origin + '/api/' + path, {
        headers: {
          Cookie: 'cibo_session=' + cookie,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
      });
    try {
      const ref = new URL(legacyLink, origin);
      const browser = await chromium.launch({ channel: 'chrome' });
      try {
        const page = await browser.newPage();
        await page
          .context()
          .addCookies([
            {
              name: 'cibo_session',
              value: cookie,
              domain: '127.0.0.1',
              path: '/api',
            },
          ]);
        await page.goto(ref.href);
        await page
          .locator('.markdown-paper [data-citation="true"]')
          .filter({ hasText: current })
          .first()
          .waitFor();
      } finally {
        await browser.close();
      }
      const response = await req(
        'files/' +
          ref.searchParams.get('file') +
          '/text?offset=' +
          ref.searchParams.get('segment'),
      );
      assert.equal(response.status, 200);
      const source = await response.json();
      assert.equal(source.revision, Number(ref.searchParams.get('revision')));
      assert.equal(source.segments[0].text, current);
      assert.equal(
        await (await req('files/' + fileA + '/preview')).text(),
        current,
      );
      if (version === 3) {
        const written=await fetch(origin+'/api/files?parent='+emptyRoot+'&name=first.md',{
          method:'POST',headers:{Cookie:'cibo_session='+cookie,Origin:origin,'Content-Type':'application/octet-stream'},
          body:'first file in restored empty root',
        });
        assert.equal(written.status,201);
        const first=await written.json();
        assert.equal(await (await req('files/'+first.id)).text(),'first file in restored empty root');
        assert.equal((await db.query('SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=$1',[first.id])).rows[0].storage_id,3);

        assert.equal(
          await (await req('files/' + fileB + '/preview')).text(),
          secondary,
        );
        const archive = 'cibo-20261204T000000Z.tar.gz.age';
        const status = join(directory, 'status');
        await mkdir(join(status, 'coverage'), { recursive: true });
        await writeFile(
          join(status, 'archives.json'),
          JSON.stringify({ files: [{ name: archive }] }),
        );
        const coverage = join(status, 'coverage', archive + '.json');
        const coverageArgs = [
          'scripts/recovery/coverage.mjs',
          join(snapshots[1].dir, 'manifest.json'),
          join(status, 'coverage'),
          archive,
        ];
        await command(process.execPath, coverageArgs);
        await db.query(
          'UPDATE doc_artcl SET del_grp_idntfr=artcl_idntfr,del_dt=now() WHERE artcl_idntfr=ANY($1::uuid[])',
          [[fileA, fileB]],
        );
        const preview = async (id) =>
          (await req('trash/purge/preview', { scope: 'selected', id })).json();
        for (const format of ['qualified', 'legacy']) {
          if (format === 'legacy')
            await writeFile(coverage, JSON.stringify([key, oldKey]));
          for (const [id, count] of [
            [fileA, 1],
            [fileB, 0],
          ]) {
            const value = await preview(id);
            assert.equal(value.coverage.currentIncluded, count);
            assert.equal(value.coverage.versionsIncluded, count);
          }
        }
        const { token } = await preview(fileB);
        assert.equal(
          (
            await req('trash/purge/confirm', {
              scope: 'selected',
              id: fileB,
              token,
            })
          ).status,
          200,
        );
        await db.query(
          'UPDATE doc_artcl SET del_grp_idntfr=NULL,del_dt=NULL WHERE artcl_idntfr=$1',
          [fileA],
        );
        const removed = [];
        while (
          await disposeReplacedObject(db, async (key, id) => {
            const target = await storage.resolveStorage(id);
            await target.s3.send(
              new DeleteObjectCommand({ Bucket: target.bucket, Key: key }),
            );
            removed.push([id, key]);
          })
        ) {}
        assert.deepEqual(
          removed.sort(),
          [
            [2, key],
            [2, oldKey],
          ].sort(),
        );
        assert.equal(await (await req('files/' + fileA)).text(), current);
      }
      const r = await req('files/' + fileA + '/versions/restore', {
        sourceRevision: 0,
        expectedRevision: 1,
      });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).sha256, hash(historical));
      assert.equal(await (await req('files/' + fileA)).text(), historical);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
