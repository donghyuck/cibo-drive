// Run from the repository root after the static web build, with local PostgreSQL,
// S3, pg_dump/pg_restore and age. Optional CIBO_TEST_RESTORE_* endpoints use
// the same test credentials on separate recovery services.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand,
  GetObjectCommand, ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from '../../apps/api/src/database.ts';
import { extractNext } from '../../apps/api/src/document-text.ts';
import { createEntry, sha256 } from '../../apps/api/src/drive-create.ts';
import { driveRouter } from '../../apps/api/src/drive.ts';
import { indexNext } from '../../apps/api/src/embeddings.ts';
import { searchPassages } from '../../apps/api/src/evidence-search.ts';
import { objectStorage } from '../../apps/api/src/object-storage.ts';
import { loadArchive, restoreSnapshot } from './restore-snapshot.mjs';
import { command } from './state.mjs';
import { credentialContext, sealSecret } from './storage.mjs';

test('restore two teams with their originals, versions, vectors and live access policy', { timeout: 120000 }, async (t) => {
  const base = process.env;
  const restoreEnv = {
    ...base,
    DATABASE_URL: base.CIBO_TEST_RESTORE_DATABASE_URL ?? base.DATABASE_URL,
    S3_ENDPOINT: base.CIBO_TEST_RESTORE_S3_ENDPOINT ?? base.S3_ENDPOINT,
    CIBO_STORAGE_BINDING_MODE: 'recovery',
  };
  for (const { DATABASE_URL, S3_ENDPOINT } of [base, restoreEnv])
    for (const address of [DATABASE_URL, S3_ENDPOINT])
      assert.ok(['127.0.0.1', 'localhost'].includes(new URL(address).hostname));
  delete restoreEnv.CIBO_STORAGE_MASTER_KEY;

  const prefix = 'teamrestore' + randomUUID().replaceAll('-', '').slice(0, 12);
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  async function createDatabase(env, suffix) {
    const name = prefix + suffix;
    const admin = new pg.Pool({ connectionString: env.DATABASE_URL });
    await admin.query('CREATE DATABASE ' + name);
    const url = new URL('/' + name, env.DATABASE_URL).href;
    const db = new pg.Pool({ connectionString: url });
    t.after(async () => {
      await db.end();
      try {
        await admin.query('DROP DATABASE ' + name);
      } finally {
        await admin.end();
      }
    });
    return { db, url };
  }
  async function createBuckets(storage, names) {
    const created = [];
    t.after(async () => {
      try {
        for (const Bucket of created) {
          const { Contents } = await storage.s3.send(new ListObjectsV2Command({ Bucket }));
          for (const { Key } of Contents ?? [])
            await storage.s3.send(new DeleteObjectCommand({ Bucket, Key }));
          await storage.s3.send(new DeleteBucketCommand({ Bucket }));
        }
      } finally {
        storage.closeStorage();
      }
    });
    for (const Bucket of names) {
      await storage.s3.send(new CreateBucketCommand({ Bucket }));
      created.push(Bucket);
    }
  }
  const source = await createDatabase(base, 'source');
  const restored = await createDatabase(restoreEnv, 'restored');
  const sourceEnv = {
    ...base,
    DATABASE_URL: source.url,
    S3_BUCKET: prefix + '-source-oci',
    CIBO_STORAGE_BINDING_MODE: 'managed',
    CIBO_STORAGE_MASTER_KEY: randomBytes(32).toString('hex'),
    CIBO_BACKUP_BUCKET: '',
    CIBO_BACKUP_COVERAGE_DIR: '',
  };
  const sourceStorage = objectStorage(sourceEnv, source.db);
  const secondSourceBucket = prefix + '-source-team';
  await createBuckets(sourceStorage, [sourceEnv.S3_BUCKET, secondSourceBucket]);
  await migrate(source.db);
  const reviewerId = randomUUID();
  await source.db.query(
    "INSERT INTO reviewer_drive(id,storage_id,prefix,principal,display_name) VALUES($1,1,'reviewer/atlas/','atlas-review','Atlas')",
    [reviewerId],
  );
  const sealedModel=sealSecret(sourceEnv,JSON.stringify(['model-setting','inference','https://model.example.test/v1/chat']),'local-model-fixture');
  await source.db.query("INSERT INTO model_setting(kind,revision,endpoint,enabled,model,dimensions,sealed_key) VALUES('inference',1,'https://model.example.test/v1/chat',false,'mock',0,$1)",[sealedModel]);
  const { rows: [{ id: user }] } = await source.db.query(
    'INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES($1,$2,$3,$4,$5) RETURNING acnt_idntfr AS id',
    ['https://accounts.google.com', 'restore-member', 'restore-member@example.test', 'active', 'viewer'],
  );
  await source.db.query("INSERT INTO doc_space(doc_space_idntfr,doc_space_nm) VALUES(2,'B팀')");
  await source.db.query(
    "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn) VALUES($1,1,'admin',true),($1,2,'editor',false)",
    [user],
  );
  const { rows: [{ id: rootA }] } = await source.db.query(
    'SELECT artcl_idntfr AS id FROM doc_artcl WHERE storage_id=1 AND up_artcl_idntfr IS NULL',
  );
  const { rows: [binding] } = await source.db.query(
    "INSERT INTO object_storage(display_name,provider,connection_state,owner_space_idntfr,team_managed,region,endpoint,bucket) VALUES('B팀 보관소','oci','active',2,true,$1,$2,$3) RETURNING *",
    [sourceEnv.S3_REGION, sourceEnv.S3_ENDPOINT, secondSourceBucket],
  );
  await source.db.query('UPDATE object_storage SET sealed_credentials=$2 WHERE storage_id=$1', [
    binding.storage_id, sealSecret(sourceEnv, credentialContext(binding), {
      accessKeyId: sourceEnv.S3_ACCESS_KEY_ID, secretAccessKey: sourceEnv.S3_SECRET_ACCESS_KEY,
    }),
  ]);
  const { rows: [{ id: rootB }] } = await source.db.query(
    "INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES(2,$1,'B팀 보관소') RETURNING artcl_idntfr AS id",
    [binding.storage_id],
  );

  async function upload(space, root, days, priorDays) {
    const body = '검수 기한은 납품 후 ' + days + '일입니다.';
    const previous = '이전 검수 기한은 납품 후 ' + priorDays + '일입니다.';
    const settings = { ...sourceStorage, db: source.db };
    const actor = { id: user, space_id: space };
    const first = await createEntry(settings, actor, root, '검수기준.md', Buffer.from(previous));
    const file = await createEntry(settings, actor, root, '검수기준.md', Buffer.from(body), undefined, { id: first.id, revision: 0 });
    assert.equal(file.id, first.id);
    assert.equal(file.revision, 1);
    return { id: file.id, root, body, previous };
  }
  const docs = [await upload(1, rootA, 10, 12), await upload(2, rootB, 21, 25)];
  const labelId=randomUUID(), privateDrive=randomUUID();
  await source.db.query("INSERT INTO drive_label(id,space_id,name,color,creator) VALUES($1,1,'사업 검수','blue',$2)",[labelId,user]);
  await source.db.query('INSERT INTO team_item_label(item_id,label_id,space_id) VALUES($1,$2,1)',[rootA,labelId]);
  await source.db.query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name) VALUES($1,$2,'google','fixture-only','private-root','private')",[privateDrive,user]);
  await source.db.query("INSERT INTO personal_item_label(drive_id,item_id,label_id) VALUES($1,'private-root',$2)",[privateDrive,labelId]);
  await source.db.query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name) VALUES($1,$2,'mybox','fixture-only','mybox-root','fixture')",[randomUUID(),user]);
  const gl=randomUUID(),glProject=randomUUID();
  await source.db.query("INSERT INTO gitlab_connection(id,account_id,origin,user_id,username,sealed_token) VALUES($1,$2,'https://gitlab.example.test',1,'fixture','private-test')",[gl,user]);
  await source.db.query("INSERT INTO gitlab_project(id,connection_id,space_id,project_id,project_path) VALUES($1,$2,1,42,'private/project')",[glProject,gl]);
  await source.db.query('INSERT INTO gitlab_project_label(space_id,project,label) VALUES(1,$1,$2)',[glProject,labelId]);
  const model = 'text-embedding-3-small@1536';
  const sourceModel = {
    model,
    async embed(input) {
      return input.map((text) => Array(1536).fill(text.includes('21일') ? 0.25 : 0.125));
    },
  };
  while (await extractNext(source.db, async (key, id, tx) => {
    const { s3, bucket } = await sourceStorage.resolveStorage(id, tx);
    return (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body;
  })) {}
  while (await indexNext(source.db, sourceModel)) {}
  const embeddings = (db) => db.query(
    'SELECT a.doc_space_idntfr AS space,i.artcl_idntfr AS id,i.sctn_sn AS passage,t.idx_mdl_nm AS model,t.idx_stts_cd AS state,i.emb_vctr AS vector FROM doc_sctn_idx i JOIN doc_artcl a USING(artcl_idntfr) JOIN doc_artcl_txt t USING(artcl_idntfr) ORDER BY space,id,passage',
  );
  const sourceVectors = (await embeddings(source.db)).rows;
  assert.deepEqual(sourceVectors.map((v) => [v.space, v.id, v.model, v.state, v.vector.length]), [
    [1, docs[0].id, model, 'ready', 1536],
    [2, docs[1].id, model, 'ready', 1536],
  ]);
  assert.deepEqual(sourceVectors.map((v) => v.vector[0]), [0.125, 0.25]);

  const oldSession = randomUUID(), oldToken = randomUUID();
  await source.db.query(
    "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr) VALUES($1,$2,now()+interval '1 hour',1)",
    [sha256(oldSession), user],
  );
  await source.db.query(
    "INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256) VALUES($1,1,'source-only',$2)",
    [user, sha256(oldToken)],
  );
  const question = '납품 후 검수 기한은 며칠인가요?';
  const before = await searchPassages(source.db, sourceModel, 'http://127.0.0.1', 1,
    { kind: 'web', hash: sha256(oldSession) }, question, 5);
  assert.equal(before.results[0].fileId, docs[0].id);
  assert.equal(before.results[0].text, docs[0].body);
  const legacyLink = new URL(before.results[0].previewUrl);

  const archives = join(directory, 'backups'), unpacked = join(directory, 'unpacked');
  const identity = join(directory, 'identity'), recipients = join(directory, 'recipients');
  await command('age-keygen', ['-o', identity]);
  await writeFile(recipients, (await command('age-keygen', ['-y', identity])) + '\n');
  await command('bash', ['scripts/recovery/run-scheduled-backup.sh', '-', archives, recipients], sourceEnv);
  const names = (await readdir(archives)).filter((name) => name.endsWith('.tar.gz.age'));
  assert.equal(names.length, 1);
  const tar = join(directory, 'snapshot.tar.gz');
  await command('age', ['-d', '-i', identity, '-o', tar, join(archives, names[0])]);
  await mkdir(unpacked);
  await command('tar', ['-xzf', tar, '-C', unpacked]);
  const manifest = await loadArchive(unpacked);
  assert.equal(manifest.version, 3);
  assert.deepEqual(manifest.storageIds, [1, binding.storage_id]);
  for (const [objects, field] of [[manifest.files, 'body'], [manifest.versions, 'previous']]) {
    assert.equal(objects.length, docs.length);
    for (const [i, doc] of docs.entries()) {
      const object = objects.find((f) => f.id === doc.id);
      assert.equal(object?.storageId, manifest.storageIds[i]);
      assert.equal(object?.sha256, sha256(doc[field]));
      assert.equal(object?.size, Buffer.byteLength(doc[field]));
    }
  }

  restoreEnv.S3_BUCKET = prefix + '-restore-oci';
  const secondRestoredBucket = prefix + '-restore-team';
  const secondaryPrefix = 'CIBO_STORAGE_' + binding.storage_id + '_S3_';
  restoreEnv[secondaryPrefix + 'BUCKET'] = secondRestoredBucket;
  for (const name of ['REGION', 'ENDPOINT', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'])
    restoreEnv[secondaryPrefix + name] = restoreEnv['S3_' + name];
  const recovery = objectStorage(restoreEnv, restored.db);
  await createBuckets(recovery, [restoreEnv.S3_BUCKET, secondRestoredBucket]);
  const targets = new Map([[1, restoreEnv.S3_BUCKET], [binding.storage_id, secondRestoredBucket]]);
  await restoreSnapshot(unpacked, manifest, restored.db, restored.url, (id) => ({
    s3: recovery.s3, bucket: targets.get(id),
  }));
  assert.equal(manifest.state.reviewer_drive.count, 1);
  assert.deepEqual((await restored.db.query('SELECT id FROM reviewer_drive')).rows, [{ id: reviewerId }]);
  await migrate(restored.db);
  assert.deepEqual((await restored.db.query('SELECT model,enabled,sealed_key FROM model_setting')).rows,[{model:'mock',enabled:false,sealed_key:sealedModel}]);
  assert.deepEqual((await embeddings(restored.db)).rows, sourceVectors);
  assert.deepEqual((await restored.db.query(
    'SELECT doc_space_idntfr AS team,team_role_cd AS role,default_yn FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 ORDER BY team', [user],
  )).rows, [{ team: 1, role: 'admin', default_yn: true }, { team: 2, role: 'editor', default_yn: false }]);
  assert.deepEqual((await restored.db.query(
    'SELECT storage_id,owner_space_idntfr,team_managed FROM object_storage ORDER BY storage_id',
  )).rows, [
    { storage_id: 1, owner_space_idntfr: 1, team_managed: false },
    { storage_id: binding.storage_id, owner_space_idntfr: 2, team_managed: true },
  ]);

  const app = express(), server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  app.use('/api', driveRouter({
    ...recovery, db: restored.db, origin, embeddings: { ...sourceModel },
    serverEnv: restoreEnv, clientId: 'fixture', masterSubject: 'operator',
    verify: async (subject) => ({ subject, email: 'restore-member@example.test' }),
  }));
  app.use(express.static('apps/web/out'));
  assert.equal((await fetch(origin + '/api/files/' + docs[0].id, {
    headers: { Cookie: 'cibo_session=' + oldSession },
  })).status, 401);

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  async function session(space) {
    const context = await browser.newContext();
    await context.route('https://accounts.google.com/**', (route) => route.abort());
    const api = (path, data) => {
      const url = origin + '/api/' + path, options = { headers: { Origin: origin } };
      return data === undefined ? context.request.get(url, options) : context.request.post(url, { ...options, data });
    };
    assert.equal((await api('login', { credential: 'restore-member' })).status(), 204);
    assert.equal((await api('teams/active', { spaceId: space })).status(), 204);
    const token = await api('mcp-tokens', { name: 'Restore acceptance' });
    assert.equal(token.status(), 201);
    const mcp = new Client({ name: 'two-team-restore', version: '1' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + (await token.json()).token } },
    }));
    t.after(() => mcp.close());
    return { context, api, call: (name, args) => mcp.callTool({ name, arguments: args }) };
  }
  const a = await session(1), b = await session(2);
  const restoredLabels=await (await a.api('labels?provider=team&item='+docs[0].id)).json();
  assert.equal(restoredLabels.labels[0].id,labelId);
  assert.equal(restoredLabels.labels[0].inherited,true);
  assert.deepEqual((await (await b.api('labels?provider=team&item='+docs[1].id)).json()).labels,[]);
  assert.equal((await b.api('labels?provider=team&item='+docs[0].id)).status(),404);
  assert.equal((await restored.db.query('SELECT count(*)::int n FROM personal_item_label')).rows[0].n,0);
  const page = await a.context.newPage();
  await page.goto(new URL(legacyLink.pathname + legacyLink.search, origin).href);
  await page.locator('.markdown-paper [data-citation="true"]').filter({ hasText: docs[0].body }).waitFor();
  assert.equal(new URL(page.url()).search, legacyLink.search);

  async function checkTeam({ api, call }, own, other) {
    const download = await api('files/' + own.id);
    assert.equal(download.status(), 200);
    assert.equal(sha256(await download.body()), sha256(own.body));
    const history = await api('files/' + own.id + '/versions');
    assert.equal(history.status(), 200);
    assert.deepEqual((await history.json()).versions.map((v) => [v.revision, v.sha256]), [
      [1, sha256(own.body)], [0, sha256(own.previous)],
    ]);
    const mcpHistory = await call('list_file_versions', { fileId: own.id });
    assert.equal(mcpHistory.isError ?? false, false);
    assert.equal(mcpHistory.structuredContent.versions.find((v) => v.revision === 0).sha256, sha256(own.previous));
    const response = await api('search/passages', { question });
    assert.equal(response.status(), 200);
    const mcpFound = await call('search_passages', { question });
    assert.equal(mcpFound.isError ?? false, false);
    for (const { results } of [await response.json(), mcpFound.structuredContent]) {
      assert.deepEqual(results.map((hit) => [hit.fileId, hit.text]), [[own.id, own.body]]);
      assert.equal(new URL(results[0].previewUrl).searchParams.get('file'), own.id);
    }
    for (const suffix of ['', '/text', '/versions']) {
      const denied = await api('files/' + other.id + suffix);
      assert.equal(denied.status(), 404);
      assert.deepEqual(Object.keys(await denied.json()), ['error']);
    }
    const denied = await call('read_file_text', { fileId: other.id });
    assert.equal(denied.structuredContent.error.code, 'NOT_FOUND');
    assert.equal(denied.isError, true);
    assert.deepEqual((await (await api('storage-roots')).json()).map((root) => root.id), [own.root]);
  }
  await checkTeam(a, docs[0], docs[1]);
  await checkTeam(b, docs[1], docs[0]);

  for (const [team, session, own] of [[1, a, docs[0]], [2, b, docs[1]]]) {
    await restored.db.query(
      'DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2', [user, team],
    );
    assert.equal((await session.api('search/passages', { question })).status(), 403);
    await assert.rejects(session.call('search_passages', { question }), { code: 403 });
    assert.equal((await session.api('files/' + own.id + '/text')).status(), 403);
    await assert.rejects(session.call('read_file_text', { fileId: own.id }), { code: 403 });
    if (team === 1) {
      assert.equal((await b.api('files/' + docs[1].id)).status(), 200);
      const unaffected = await b.call('search_passages', { question });
      assert.deepEqual(unaffected.structuredContent.results.map((hit) => hit.fileId), [docs[1].id]);
    }
  }
  t.diagnostic('v3 restore: 2 teams, 2 original SHA-256 matches, 2 version SHA-256 matches, 2 identical 1536-dimensional vectors');
});
