import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import express from 'express';
import { chromium } from 'playwright-core';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';
import { storageTarget } from '../../../scripts/recovery/storage.mjs';
import { embeddingProvider, indexNext } from './embeddings.js';
import { currentEmbeddingKey } from './embedding-key.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test(
  'administrator verifies storage, activates roots and rotates working credentials',
  { timeout: 100000 },
  async (t) => {
    const base = process.env;
    assert.ok(
      [base.DATABASE_URL!, base.S3_ENDPOINT!].every((u) =>
        ['127.0.0.1', 'localhost'].includes(new URL(u).hostname),
      ),
    );
    const run = randomUUID().replaceAll('-', '').slice(0, 12);
    const schema = 'storage_test_' + run;
    const admin = new pg.Pool({ connectionString: base.DATABASE_URL });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString: base.DATABASE_URL,
      options: '-c search_path=' + schema,
    });
    t.after(async () => {
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(db);
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const env = {
      ...base,
      CIBO_STORAGE_MASTER_KEY: randomBytes(32).toString('hex'),
      CIBO_EMBED_MODEL: 'text-embedding-3-small',
      CIBO_EMBED_DIMENSIONS: '1536',
      CIBO_EMBED_URL: origin + '/embedding',
      CIBO_EMBED_API_KEY: 'initial-key',
    };
    const makeTarget: typeof storageTarget = (coords, creds) =>
      storageTarget({ ...coords, endpoint: base.S3_ENDPOINT! }, creds);
    const storage = objectStorage(env, db, makeTarget);
    const buckets = ['oci-' + run, 'naver-' + run, 'naver-other-' + run];
    for (const bucket of buckets)
      await storage.s3.send(new CreateBucketCommand({ Bucket: bucket }));
    t.after(async () => {
      for (const Bucket of buckets) {
        const list = await storage.s3.send(
          new ListObjectsV2Command({ Bucket }),
        );
        for (const x of list.Contents ?? [])
          await storage.s3.send(
            new DeleteObjectCommand({ Bucket, Key: x.Key }),
          );
        await storage.s3.send(new DeleteBucketCommand({ Bucket }));
      }
      storage.closeStorage();
    });
    const seen: string[] = [];
    app.post('/embedding', express.json(), (req, res) => {
      const key = req.headers.authorization || '';
      seen.push(key);
      if (!['Bearer initial-key', 'Bearer second-key'].includes(key)) {
        res.sendStatus(401);
        return;
      }
      res.json({
        model: env.CIBO_EMBED_MODEL,
        data: req.body.input.map((_: string, index: number) => ({
          index,
          embedding: Array(1536).fill(0.1),
        })),
      });
    });
    const embeddings = embeddingProvider(
      env,
      undefined,
      currentEmbeddingKey(db, env),
    )!;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        serverEnv: env,
        makeStorageTarget: makeTarget,
        db,
        embeddings,
        origin,
        clientId: 'fixture',
        masterSubject: 'owner',
        verify: async (subject) => ({
          subject,
          email: subject + '@example.com',
        }),
      }),
    );
    app.use(express.static('apps/web/out'));
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    });
    const login = async (subject: string) => {
      const ctx = await browser.newContext();
      await ctx.request.post(origin + '/api/login', {
        headers: { Origin: origin },
        data: { credential: subject },
      });
      return ctx;
    };
    await page.request.post(origin + '/api/login', {
      headers: { Origin: origin },
      data: { credential: 'owner' },
    });
    await db.query(
      'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr) SELECT acnt_idntfr,1 FROM user_acnt',
    );
    const ctx = await login('viewer');
    await db.query(
      "UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='viewer'",
    );
    const api = (path: string, data: unknown = {}) =>
      page.request.post(origin + '/api/' + path, {
        headers: { Origin: origin },
        data,
      });
    const roots = async () =>
      (await (
        await page.request.get(origin + '/api/storage-roots')
      ).json()) as { id: string; name: string; storageId: number }[];
    const before = await roots();
    assert.equal(before.length, 1);
    assert.equal(
      (await ctx.request.get(origin + '/api/admin/storage')).status(),
      403,
    );
    assert.equal(
      (await ctx.request.get(origin + '/api/storage-roots')).status(),
      403,
    );
    await page.goto(origin);
    await page
      .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
      .click();
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    await button('설정').click();
    await button('저장소 연결').click();
    const keys = {
      accessKeyId: base.S3_ACCESS_KEY_ID!,
      secretAccessKey: base.S3_SECRET_ACCESS_KEY!,
    };
    await page.getByLabel('표시 이름').fill('프로젝트 자료');
    await page.getByLabel('사업자').selectOption('naver');
    await page.getByLabel('버킷 이름').fill(buckets[1]);
    await page
      .getByLabel('Access Key ID', { exact: true })
      .fill(keys.accessKeyId);
    await page
      .getByLabel('Secret Access Key', { exact: true })
      .fill(keys.secretAccessKey);
    await button('저장소 등록').click();
    const card = page
      .locator('.storage-settings article')
      .filter({ hasText: '프로젝트 자료' });
    const activate = card.getByRole('button', { name: '루트 활성화' });
    await activate.waitFor();
    assert.ok(await activate.isDisabled());
    assert.equal((await api('admin/storage/2/activate')).status(), 409);
    assert.deepEqual(await roots(), before);
    await card.getByRole('button', { name: '연결 시험' }).click();
    await page.getByText('연결 시험을 통과했습니다.').waitFor();
    await activate.click();
    await page.getByText('루트를 활성화했습니다.').waitFor();
    assert.equal((await api('admin/storage/2/activate')).status(), 200);
    const root = (await roots()).find((r) => r.name === '프로젝트 자료')!;
    assert.equal((await api('folders', {name:'NAVER 교차 검색', parent:root.id})).status(), 201);
    await button('작업 공간으로 돌아가기').click();
    const sidebarRoot = page.locator('#desktop-sidebar').getByRole('button', { name: root.name, exact: true });
    await page.getByLabel('파일 검색 범위').selectOption('space');
    await page.getByLabel('파일명 검색').fill('NAVER 교차 검색');
    await button('NAVER 교차 검색').click();
    await page.getByRole('heading', { name: 'NAVER 교차 검색', level: 1, exact: true }).waitFor();
    assert.equal(await sidebarRoot.getAttribute('aria-current'), 'page');
    await button('최상위로').click();
    await page.getByRole('heading', { name: root.name, level: 1, exact: true }).waitFor();
    const upload = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        new URL(r.url()).pathname === '/api/files',
    );
    await page.getByLabel('업로드할 파일').setInputFiles({
      name: 'note.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('secondary bucket'),
    });
    const uploaded = await upload;
    assert.equal(uploaded.status(), 201, await uploaded.text());
    const uploadedFile = await uploaded.json();
    await page.getByText('note.md', { exact: true }).first().waitFor();
    const {
      rows: [file],
    } = await db.query(
      'SELECT storage_id,s3_objt_key,artcl_idntfr FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_idntfr=$2',
      [root.id, uploadedFile.id],
    );
    assert.equal(file.storage_id, 2);
    const bytes = await storage.s3.send(
      new GetObjectCommand({ Bucket: buckets[1], Key: file.s3_objt_key }),
    );
    assert.equal(await bytes.Body!.transformToString(), 'secondary bucket');
    assert.equal(
      (await (await page.request.get(origin + '/api/folder')).json()).current
        .id,
      before[0].id,
    );
    const oci = {
      provider: 'oci',
      displayName: '다른 OCI',
      region: 'ap-seoul-1',
      namespace: 'testnamespace',
      bucket: buckets[0],
      ...keys,
    };
    const naver = {
      provider: 'naver',
      displayName: '두 번째 NAVER',
      region: 'kr-standard',
      bucket: buckets[2],
      ...keys,
    };
    for (const [index, input] of [oci, naver].entries()) {
      const reg = await api('admin/storage', input);
      assert.equal(reg.status(), 201);
      const { id } = await reg.json();
      assert.equal(id, index + 3);
      assert.equal((await api('admin/storage/' + id + '/test')).status(), 200);
      assert.equal(
        (await api('admin/storage/' + id + '/activate')).status(),
        200,
      );
      assert.equal((await api('admin/storage', input)).status(), 409);
    }
    assert.equal((await roots()).length, 4);
    const token = await api('mcp-tokens', { name: 'Root discovery' });
    assert.ok(token.ok());
    const mcp = new Client({ name: 'stage2', version: '1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: {
          headers: { Authorization: 'Bearer ' + (await token.json()).token },
        },
      }),
    );
    try {
      const listing = (
        await mcp.callTool({ name: 'list_folder', arguments: {} })
      ).structuredContent as { roots: unknown[]; folder: { id: string } };
      assert.deepEqual(listing.roots, await roots());
      assert.equal(listing.folder.id, before[0].id);
    } finally {
      await mcp.close();
    }
    const bad = { ...keys, secretAccessKey: 'incorrect-fixture-key' };
    assert.equal((await api('admin/storage/2/credentials', bad)).status(), 422);
    assert.equal(
      (await api('admin/storage/2/credentials', keys)).status(),
      200,
    );
    assert.equal(
      await (
        await page.request.get(origin + '/api/files/' + file.artcl_idntfr)
      ).text(),
      'secondary bucket',
    );
    const list = await (
      await page.request.get(origin + '/api/admin/storage')
    ).text();
    assert.ok(
      !list.includes(keys.secretAccessKey) &&
        !list.includes('accessKeyId') &&
        !list.includes('sealed_credentials'),
    );
    const prepare = (id: string) =>
      db.query(
        "UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2,srch_sctn_list=$2 WHERE artcl_idntfr=$1",
        [
          id,
          JSON.stringify([
            { unit: 'line', start: 1, end: 1, text: 'secondary bucket' },
          ]),
        ],
      );
    await prepare(file.artcl_idntfr);
    const awaitingKey = embeddingProvider(
      {
        ...env,
        CIBO_EMBED_URL: 'https://api.openai.com/v1/embeddings',
        CIBO_EMBED_API_KEY: '',
      },
      undefined,
      async () => undefined,
    )!;
    assert.equal(await indexNext(db, awaitingKey), false);
    assert.equal(
      (
        await db.query(
          'SELECT idx_stts_cd FROM doc_artcl_txt WHERE artcl_idntfr=$1',
          [file.artcl_idntfr],
        )
      ).rows[0].idx_stts_cd,
      'pending',
    );
    assert.equal(await indexNext(db, embeddings), true);
    const existing = async () =>
      (
        await db.query(
          'SELECT a.cn_ver_no,t.idx_stts_cd,i.emb_vctr FROM doc_artcl a JOIN doc_artcl_txt t USING(artcl_idntfr) JOIN doc_sctn_idx i USING(artcl_idntfr) WHERE a.artcl_idntfr=$1',
          [file.artcl_idntfr],
        )
      ).rows;
    const baseline = await existing();
    assert.equal(baseline[0].idx_stts_cd, 'ready');
    const oldLink = '/api/files/' + file.artcl_idntfr;
    await embeddings.embed(['before']);
    assert.equal(
      (await api('admin/embedding-key', { key: 'bad-key' })).status(),
      422,
    );
    await embeddings.embed(['after failure']);
    assert.equal(seen.at(-1), 'Bearer initial-key');
    assert.equal(
      (await api('admin/embedding-key', { key: 'second-key' })).status(),
      204,
    );
    assert.deepEqual(await existing(), baseline);
    assert.equal(await indexNext(db, embeddings), false);
    const fresh = await page.request.post(
      origin + '/api/files?parent=' + root.id + '&name=new.md',
      {
        headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
        data: Buffer.from('new evidence after rotation'),
      },
    );
    assert.equal(fresh.status(), 201);
    await prepare((await fresh.json()).id);
    assert.equal(await indexNext(db, embeddings), true);
    assert.equal(seen.at(-1), 'Bearer second-key');
    assert.equal(
      await (await page.request.get(origin + oldLink)).text(),
      'secondary bucket',
    );
    await embeddings.embed(['uncached question']);
    assert.equal(seen.at(-1), 'Bearer second-key');
  },
);
