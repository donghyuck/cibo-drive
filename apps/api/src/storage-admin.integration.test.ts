import {checkUploadBatch} from './upload-batch.fixture.test.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { extractNext } from './document-text.js';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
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
import {
  credentialContext,
  openSecret,
  storageTarget,
} from '../../../scripts/recovery/storage.mjs';
import { embeddingProvider, indexNext } from './embeddings.js';
import { readText } from './drive-reads.js';
import { previewLink } from './evidence-search.js';
import { currentEmbeddingKey } from './embedding-key.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test(
  'administrator manages and discovers storage while preserving existing file links and versions',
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
      S3_BUCKET: 'legacy-' + run,
      CIBO_STORAGE_MASTER_KEY: randomBytes(32).toString('hex'),
      CIBO_EMBED_MODEL: 'text-embedding-3-small',
      CIBO_EMBED_DIMENSIONS: '1536',
      CIBO_EMBED_URL: origin + '/embedding',
      CIBO_EMBED_API_KEY: 'initial-key',
    };
    let blockedBucket: string | undefined;
    let blockBucketListing = false;
    const makeTarget: typeof storageTarget = (coords, creds) => {
      const target = storageTarget(
        { ...coords, endpoint: base.S3_ENDPOINT! },
        creds,
      );
      target.s3.middlewareStack.add(
        (next, context) => async (args) => {
          if (
            blockBucketListing &&
            context.commandName === 'ListBucketsCommand'
          )
            throw new Error('Fixture account cannot list buckets');
          if (
            target.bucket === blockedBucket &&
            context.commandName === 'GetObjectCommand'
          )
            throw new Error('Fixture bucket unavailable');
          return next(args);
        },
        { step: 'initialize', name: 'simulateUnavailableBucket' },
      );
      return target;
    };
    const storage = objectStorage(env, db, makeTarget);
    const buckets = ['oci-' + run, 'naver-' + run, 'naver-other-' + run];
    for (const bucket of [env.S3_BUCKET, ...buckets])
      await storage.s3.send(new CreateBucketCommand({ Bucket: bucket }));
    t.after(async () => {
      for (const Bucket of [env.S3_BUCKET, ...buckets]) {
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
    const ownerContext = await browser.newContext({locale:'ko-KR',viewport: { width: 1440, height: 960 },
    });
    const page = await ownerContext.newPage();
    const login = async (subject: string) => {
      const ctx = await browser.newContext({locale:'ko-KR'});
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
      'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,role_cd FROM user_acnt',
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
      ).json()) as {
        id: string;
        name: string;
        folderName: string;
        storageId: number;
      }[];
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
    await page.locator('.drive-overview-open').filter({hasText:/^OCI$/}).click();
    const originalText = '기존 OCI 원문과 인용 위치를 보존합니다.';
    const checksum = (text: string) =>
      createHash('sha256').update(text).digest('hex');
    async function webUpload(name: string, body: string) {
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' &&
          new URL(r.url()).pathname === '/api/files',
      );
      await page.locator('.td-create summary').click();
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button',{name:'파일 올리기',exact:true}).click();
      await (await chooser).setFiles({
        name,
        mimeType: 'text/markdown',
        buffer: Buffer.from(body),
      });
      const uploaded = await response;
      assert.equal(uploaded.status(), 201, await uploaded.text());
      await page.getByRole('button', {name:name+' 미리보기',exact:true}).waitFor();
      return (await uploaded.json()).id as string;
    }
    const legacyId = await webUpload('legacy.md', originalText);
    const seedSource = (id: string, text: string) =>
      db.query(
        "UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2 WHERE artcl_idntfr=$1",
        [id, JSON.stringify([{ unit: 'line', start: 1, end: 1, text }])],
      );
    await seedSource(legacyId, originalText);
    const historicalPage = await readText(db, 1, legacyId, 0, 1);
    const legacyLink = previewLink(
      origin,
      legacyId,
      0,
      0,
      [...originalText].length,
      historicalPage.revision,
      true,
    );
    async function assertObject(
      id: string,
      storageId: number,
      bucket: string,
      body: string,
    ) {
      const {
        rows: [entry],
      } = await db.query(
        'SELECT storage_id,s3_objt_key FROM doc_artcl WHERE artcl_idntfr=$1',
        [id],
      );
      assert.equal(entry.storage_id, storageId);
      assert.equal(
        await (
          await storage.s3.send(
            new GetObjectCommand({ Bucket: bucket, Key: entry.s3_objt_key }),
          )
        ).Body!.transformToString(),
        body,
      );
    }
    await assertObject(legacyId, 1, env.S3_BUCKET, originalText);
    await page
      .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
      .click();
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    async function openStorageSettings() {
      await button('설정').click();
      await page.getByRole('navigation',{name:'설정 메뉴'}).getByRole('button',{name:'저장소',exact:true}).click();
      const systemScope = button('시스템 저장소');
      if (await systemScope.isVisible()) await systemScope.click();
    }
    await openStorageSettings();
    const initialStorage = page.locator('.storage-settings .storage-entry');
    await initialStorage
      .getByRole('heading', { name: 'OCI', exact: true })
      .waitFor();
    assert.equal(await initialStorage.count(), 1);
    assert.match(await initialStorage.innerText(), /활성 루트/);
    await initialStorage.locator('.storage-row-identity small').filter({hasText:env.S3_BUCKET}).waitFor();
    const management = initialStorage.getByRole('button', {
      name: '연결 관리',
    });
    assert.equal(
      await initialStorage.getByText(env.S3_BUCKET, {exact:true}).isVisible(),
      false,
    );
    await management.click();
    assert.equal(
      await initialStorage.getByText(env.S3_BUCKET, {exact:true}).isVisible(),
      true,
    );
    await initialStorage.getByText('환경 설정', { exact: true }).waitFor();
    const store = async () =>
      (await db.query('SELECT * FROM object_storage WHERE storage_id=1'))
        .rows[0];
    const initialBinding = await store();
    const importPath = 'admin/storage/1/import-environment';
    assert.equal(
      (
        await ctx.request.post(origin + '/api/' + importPath, {
          headers: { Origin: origin },
          data: {},
        })
      ).status(),
      403,
    );
    blockedBucket = env.S3_BUCKET;
    try {
      assert.equal((await api(importPath)).status(), 422);
    } finally {
      blockedBucket = undefined;
    }
    assert.deepEqual(await store(), initialBinding);
    assert.deepEqual(await roots(), before);
    await management.click();
    assert.equal(await page.getByLabel('표시 이름').isVisible(), false);

    const rename = (
      subject: typeof page.request,
      id: number,
      displayName: string,
    ) =>
      subject.post(origin + '/api/admin/storage/' + id + '/name', {
        headers: { Origin: origin },
        data: { displayName },
      });
    assert.equal(
      (await rename(ctx.request, 1, '허용되지 않은 이름')).status(),
      403,
    );
    assert.equal((await rename(page.request, 1, '   ')).status(), 400);
    assert.equal((await rename(page.request, 1, 'invalid/name')).status(), 400);
    await initialStorage.getByRole('button', { name: '이름 변경' }).click();
    const newName = '운영 문서';
    await page.getByLabel('새 저장소 이름').fill(newName);
    await button('이름 저장').click();
    await initialStorage
      .getByRole('heading', { name: newName, exact: true })
      .waitFor();
    const renamedRoots = [{ ...before[0], name: newName, folderName: newName }];
    assert.deepEqual(await roots(), renamedRoots);
    await button('작업 공간으로 돌아가기').click();
    await page
      .locator('#desktop-sidebar')
      .getByRole('button', { name: newName, exact: true })
      .click();
    await page
      .getByRole('heading', { name: newName, level: 1, exact: true })
      .waitFor();
    await assertObject(legacyId, 1, env.S3_BUCKET, originalText);

    await page
      .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
      .click();
    await openStorageSettings();

    const keys = {
      accessKeyId: base.S3_ACCESS_KEY_ID!,
      secretAccessKey: base.S3_SECRET_ACCESS_KEY!,
    };
    const listPath = 'admin/storage/buckets';
    assert.equal(
      (
        await ctx.request.post(origin + '/api/' + listPath, {
          headers: { Origin: origin },
          data: {},
        })
      ).status(),
      403,
    );
    const picker = page.getByRole('combobox', {
      name: '버킷 목록',
      exact: true,
    });
    const secretKey = page.getByLabel('Secret Access Key', { exact: true });
    const listResponse = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/' + listPath,
      );
    const beginRegistration = async () => {
      await button('저장소 추가').click();
      await page.getByLabel('표시 이름').fill('프로젝트 자료');
      await page.getByLabel('사업자').selectOption('naver');
      await page
        .getByLabel('Access Key ID', { exact: true })
        .fill(keys.accessKeyId);
      await secretKey.fill(keys.secretAccessKey);
      assert.equal(await picker.isDisabled(), true);
    };

    let discoveryCalls = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/' + listPath
      )
        discoveryCalls++;
    });
    await beginRegistration();
    await page
      .locator('.storage-add-form')
      .getByRole('button', { name: '취소' })
      .click();

    await button('저장소 추가').click();
    await page.getByLabel('OCI 리전').fill('ap-seoul-1');
    await page.getByLabel('OCI 네임스페이스').fill('testnamespace');
    await page
      .getByLabel('Access Key ID', { exact: true })
      .fill(keys.accessKeyId);
    await secretKey.fill(keys.secretAccessKey);
    const ociList = listResponse();
    await secretKey.press('Tab');
    assert.equal((await ociList).status(), 200);
    assert.equal(discoveryCalls, 1);
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLSelectElement &&
        document.activeElement.name === 'bucket',
    );
    await picker.selectOption(buckets[0]);
    assert.equal(await picker.inputValue(), buckets[0]);
    await page
      .locator('.storage-add-form')
      .getByRole('button', { name: '취소' })
      .click();

    blockBucketListing = true;
    await beginRegistration();
    const denied = listResponse();
    await secretKey.press('Tab');
    assert.equal((await denied).status(), 422);
    await page
      .getByText('버킷 목록을 조회할 수 없습니다.', { exact: false })
      .waitFor();
    await page.getByLabel('버킷 이름').fill(buckets[2]);
    assert.equal(await page.getByLabel('버킷 이름').inputValue(), buckets[2]);
    assert.equal(await button('저장소 등록').isEnabled(), true);
    await page
      .locator('.storage-add-form')
      .getByRole('button', { name: '취소' })
      .click();

    blockBucketListing = false;
    await beginRegistration();
    const listed = listResponse();
    await secretKey.press('Tab');
    const result = await listed;
    assert.equal(result.status(), 200, await result.text());
    assert.ok((await result.json()).buckets.includes(buckets[1]));
    await picker.selectOption(buckets[1], { timeout: 4000 });
    assert.equal(await picker.inputValue(), buckets[1]);
    await button('직접 입력').click();
    await page.getByLabel('버킷 이름').fill(buckets[2]);
    await button('목록에서 선택').click();
    assert.equal(await picker.inputValue(), buckets[2]);
    await picker.selectOption(buckets[1]);
    assert.deepEqual(await roots(), renamedRoots);
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM object_storage')).rows[0]
        .n,
      1,
    );
    await button('저장소 등록').click();
    const card = page
      .locator('.storage-settings .storage-entry')
      .filter({ hasText: '프로젝트 자료' });
    const activate = card.getByRole('button', { name: '루트 활성화' });
    await activate.waitFor();
    assert.ok(await activate.isDisabled());
    assert.equal((await api('admin/storage/2/activate')).status(), 409);
    assert.equal(
      (await api('admin/storage/2/import-environment')).status(),
      409,
    );
    assert.equal(
      (await rename(page.request, 2, ' ' + newName + ' ')).status(),
      409,
    );
    assert.deepEqual(await roots(), renamedRoots);
    const connectionTest = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/storage/2/test' && response.request().method() === 'POST');
    await card.getByRole('button', { name: '연결 시험', exact:true }).click();
    const tested = await connectionTest;
    assert.equal(tested.status(), 200, await tested.text());
    await page.getByText('연결 시험을 통과했습니다.').waitFor();
    await activate.click();
    await page.getByText('루트를 활성화했습니다.').waitFor();
    assert.equal((await api('admin/storage/2/activate')).status(), 200);
    const root = (await roots()).find((r) => r.name === '프로젝트 자료')!;
    assert.equal(
      (
        await api('folders', { name: 'NAVER 교차 검색', parent: root.id })
      ).status(),
      201,
    );
    await button('작업 공간으로 돌아가기').click();
    const sidebarRoot = page
      .locator('#desktop-sidebar')
      .getByRole('button', { name: root.name, exact: true });
    await button('검색 필터').click();
    await page.getByLabel('파일 검색 범위').selectOption('space');
    await page.getByLabel('파일명 검색').fill('NAVER 교차 검색');
    await button('NAVER 교차 검색').click();
    await page
      .getByRole('heading', { name: 'NAVER 교차 검색', level: 1, exact: true })
      .waitFor();
    // The heading renders while the folder request is still pending.
    await sidebarRoot.and(page.locator('[aria-current="page"]')).waitFor();
    await button('NAVER 교차 검색 경로 메뉴').click();
    await page.getByRole('group',{name:'폴더 경로 선택'}).getByRole('button',{name:root.name,exact:true}).click();
    await page
      .getByRole('heading', { name: root.name, level: 1, exact: true })
      .waitFor();
    await page.getByRole('status', { name: '폴더를 불러오는 중…' }).waitFor({ state: 'hidden' });
    await checkUploadBatch(page, '업로드할 파일', 'files');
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
    await page.getByRole('button', {name:'note.md 미리보기',exact:true}).waitFor();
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
    await db.query(
      "UPDATE mcp_acs_tkn SET wrt_aprv_yn=true,edit_aprv_yn=true WHERE tkn_nm='Root discovery'",
    );
    const mcp = new Client({ name: 'storage-root-integration', version: '1' });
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
      const original = await page.context().newPage();
      await original.goto(legacyLink);
      await original
        .locator('.markdown-paper [data-citation="true"]')
        .filter({ hasText: originalText })
        .first()
        .waitFor();
      await original.close();

      await db.query(`INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete)
      SELECT artcl_idntfr,doc_space_idntfr,'work',true,true,true FROM doc_artcl
      WHERE up_artcl_idntfr IS NULL AND doc_space_idntfr=1`);
      async function reserve(name: string, text: string, parentId?: string) {
        const ticket = await mcp.callTool({
          name: 'prepare_file_upload',
          arguments: {
            name,
            parentId,
            size: Buffer.byteLength(text),
            sha256: checksum(text),
          },
        });
        assert.ok(!ticket.isError, JSON.stringify(ticket.content));
        return {...ticket.structuredContent,...ticket._meta};
      }
      const send = (ticket: Record<string, unknown>, text: string) =>
        page.request.put(String(ticket.uploadUrl), {
          headers: {
            Authorization: 'Bearer ' + ticket.uploadToken,
            'Content-Type': 'application/octet-stream',
          },
          data: Buffer.from(text),
        });
      async function mcpUpload(name: string, text: string, parentId?: string) {
        const uploaded = await send(await reserve(name, text, parentId), text);
        assert.equal(uploaded.status(), 200, await uploaded.text());
        return (await uploaded.json()).id as string;
      }
      const alternateOci = (await roots()).find((r) => r.storageId === 3)!;
      await assertObject(
        await mcpUpload('explicit-oci.md', 'explicit OCI', alternateOci.id),
        3,
        buckets[0],
        'explicit OCI',
      );
      await assertObject(
        await mcpUpload('default-oci.md', 'default OCI fallback'),
        1,
        env.S3_BUCKET,
        'default OCI fallback',
      );
      const folder = await mcp.callTool({
        name: 'create_folder',
        arguments: { name: 'MCP projects', parentId: root.id },
      });
      assert.ok(!folder.isError);
      const child = String(folder.structuredContent!.id);
      const naverId = await mcpUpload('mcp-naver.md', 'MCP NAVER', child);
      await assertObject(naverId, 2, buckets[1], 'MCP NAVER');

      assert.equal(
        (
          await api('entries/' + naverId + '/move', { parent: before[0].id })
        ).status(),
        409,
      );
      const move = await mcp.callTool({
        name: 'move_entry',
        arguments: { id: naverId, parent: before[0].id, expectedParent: child },
      });
      assert.ok(move.isError);
      const targets = await (
        await page.request.get(origin + '/api/destinations/' + naverId)
      ).json();
      assert.ok(targets.some((x: { id: string }) => x.id === root.id));
      assert.ok(!targets.some((x: { id: string }) => x.id === before[0].id));

      const suspendedBody = 'blocked reserved body',
        pending = await reserve('blocked.md', suspendedBody, root.id);
      const reserveReplacement = async (
        id: string,
        name: string,
        parent: string,
        text: string,
      ) => {
        const ticket = await mcp.callTool({
          name: 'prepare_file_replacement',
          arguments: {
            fileId: id,
            expectedName: name,
            expectedParent: parent,
            revision: 0,
            size: Buffer.byteLength(text),
            sha256: checksum(text),
          },
        });
        assert.ok(!ticket.isError, JSON.stringify(ticket.content));
        return {...ticket.structuredContent,...ticket._meta};
      };
      const pendingEdit = await reserveReplacement(
        naverId,
        'mcp-naver.md',
        child,
        'blocked edit',
      );
      for (let i = 0; i < 27; i++)
        await reserve('pending-' + i + '.md', suspendedBody, root.id);
      const capped = await mcp.callTool({
        name: 'prepare_file_upload',
        arguments: {
          name: 'reservation-cap.md',
          parentId: root.id,
          size: Buffer.byteLength(suspendedBody),
          sha256: checksum(suspendedBody),
        },
      });
      assert.ok(capped.isError);
      assert.match(JSON.stringify(capped.content), /진행 중인 업로드/);
      assert.equal(
        (await api('admin/storage/2/write-state', { paused: true })).status(),
        204,
      );
      assert.equal((await send(pending, suspendedBody)).status(), 409);
      assert.equal((await send(pendingEdit, 'blocked edit')).status(), 409);
      await assertObject(
        await mcpUpload('oci-while-naver-paused.md', 'OCI during NAVER pause'),
        1,
        env.S3_BUCKET,
        'OCI during NAVER pause',
      );
      const blockedWeb = await page.request.post(
        origin + '/api/files?parent=' + root.id + '&name=web-blocked.md',
        {
          headers: {
            Origin: origin,
            'Content-Type': 'application/octet-stream',
          },
          data: Buffer.from('blocked web'),
        },
      );
      assert.equal(blockedWeb.status(), 409);
      await assertObject(naverId, 2, buckets[1], 'MCP NAVER');
      assert.equal(
        (await page.request.get(origin + '/api/files/' + legacyId)).status(),
        200,
      );
      assert.equal(
        (await api('admin/storage/2/write-state', { paused: false })).status(),
        204,
      );
      assert.equal((await send(pending, suspendedBody)).status(), 409);
      await assertObject(
        await mcpUpload('resumed.md', 'new reservation after resume', root.id),
        2,
        buckets[1],
        'new reservation after resume',
      );

      const naverReplacement = 'new NAVER version';
      const naverReplaced = await send(
        await reserveReplacement(
          naverId,
          'mcp-naver.md',
          child,
          naverReplacement,
        ),
        naverReplacement,
      );
      assert.equal(naverReplaced.status(), 200, await naverReplaced.text());
      await assertObject(naverId, 2, buckets[1], naverReplacement);
      const navRestore = await api('files/' + naverId + '/versions/restore', {
        sourceRevision: 0,
        expectedRevision: 1,
      });
      assert.equal(navRestore.status(), 200, await navRestore.text());
      await assertObject(naverId, 2, buckets[1], 'MCP NAVER');

      const replacement = '교체한 OCI 원문';
      const replaced = await send(
        await reserveReplacement(
          legacyId,
          'legacy.md',
          before[0].id,
          replacement,
        ),
        replacement,
      );
      assert.equal(replaced.status(), 200, await replaced.text());
      await assertObject(legacyId, 1, env.S3_BUCKET, replacement);
      const versions = await mcp.callTool({
        name: 'list_file_versions',
        arguments: { fileId: legacyId },
      });
      assert.deepEqual(
        (
          versions.structuredContent!.versions as {
            revision: number;
            sha256: string;
          }[]
        ).map((v) => [v.revision, v.sha256]),
        [
          [1, checksum(replacement)],
          [0, checksum(originalText)],
        ],
      );
      const versionList = async () => {
        const response = await page.request.get(
          origin + '/api/files/' + legacyId + '/versions',
        );
        assert.equal(response.status(), 200);
        return response.json();
      };
      const beforeVersions = await versionList();
      const beforeImportRoots = await roots();
      await seedSource(legacyId, replacement);
      const sourceBeforeImport = await readText(db, 1, legacyId, 0, 1);
      const linkBeforeImport = previewLink(
        origin,
        legacyId,
        0,
        0,
        [...replacement].length,
        sourceBeforeImport.revision,
        true,
      );
      await page
        .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
        .click();
      await openStorageSettings();
      const ociConnection = page.locator('.storage-entry').filter({
        has: page.getByRole('heading', { name: newName, exact: true }),
      });
      await ociConnection.getByRole('button', { name: '연결 관리' }).click();
      await ociConnection
        .getByRole('button', { name: 'DB 관리로 전환' })
        .click();
      await ociConnection
        .getByRole('button', { name: '연결 시험 후 전환' })
        .click();
      await ociConnection.getByText('DB 관리', { exact: true }).waitFor();
      await page.getByText('검증한 OCI 연결을 DB에 저장했습니다.').waitFor();
      const imported = await store();
      assert.equal(imported.storage_id, 1);
      assert.equal(imported.bucket, env.S3_BUCKET);
      assert.equal(imported.endpoint, env.S3_ENDPOINT);
      assert.equal(imported.region, env.S3_REGION);
      assert.ok(imported.sealed_credentials);
      assert.equal(
        imported.sealed_credentials.includes(keys.secretAccessKey),
        false,
      );
      assert.deepEqual(
        openSecret(
          env,
          credentialContext(imported),
          imported.sealed_credentials,
        ),
        keys,
      );
      assert.equal((await api(importPath)).status(), 200);
      assert.equal(
        (await store()).sealed_credentials,
        imported.sealed_credentials,
      );
      assert.deepEqual(await roots(), beforeImportRoots);
      assert.deepEqual(await versionList(), beforeVersions);
      const currentFile = await page.request.get(
        origin + '/api/files/' + legacyId,
      );
      assert.equal(await currentFile.text(), replacement);
      const sourcePage = await page.context().newPage();
      try {
        await sourcePage.goto(linkBeforeImport);
        await sourcePage
          .locator('.markdown-paper [data-citation="true"]')
          .filter({ hasText: replacement })
          .first()
          .waitFor({ timeout: 6000 });
      } finally {
        await sourcePage.close();
      }
      const restored = await api('files/' + legacyId + '/versions/restore', {
        sourceRevision: 0,
        expectedRevision: 1,
      });
      assert.equal(restored.status(), 200, await restored.text());
      assert.equal((await restored.json()).id, legacyId);
      await assertObject(legacyId, 1, env.S3_BUCKET, originalText);
      const doubleRestore = await mcp.callTool({
        name: 'restore_file_version',
        arguments: {
          fileId: legacyId,
          sourceRevision: 1,
          expectedRevision: 2,
        },
      });
      assert.ok(!doubleRestore.isError, JSON.stringify(doubleRestore.content));
      assert.equal(doubleRestore.structuredContent!.revision, 3);
      await assertObject(legacyId, 1, env.S3_BUCKET, replacement);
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

    const python = fileURLToPath(
      new URL('../extraction/.venv/bin/python', import.meta.url),
    );
    const fixture = fileURLToPath(
      new URL('../fixtures/comparison.py', import.meta.url),
    );
    const documents = JSON.parse(
      execFileSync(python, [fixture], { encoding: 'utf8' }),
    );
    const pdf = Buffer.from(documents.at(-1), 'base64');
    const response = await page.request.post(
      origin + '/api/files?parent=' + root.id + '&name=naver-preview.pdf',
      {
        headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
        data: pdf,
      },
    );
    assert.equal(response.status(), 201, await response.text());
    const pdfId = (await response.json()).id;
    while (
      await extractNext(db, async (key, id, tx) => {
        const { s3, bucket } = await storage.resolveStorage(id, tx);
        const bytes = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
        );
        return bytes.Body as Readable;
      })
    ) {}
    const pdfContent = await readText(db, 1, pdfId, 0, 1);
    assert.equal(pdfContent.status, 'ready');
    assert.match(pdfContent.segments[0].text, /Robotics reference guide/);
    const preview = await page.request.get(
      origin + '/api/files/' + pdfId + '/preview',
      { headers: { Range: 'bytes=0-4' } },
    );
    assert.equal(preview.status(), 206);
    assert.equal(await preview.text(), '%PDF-');

    blockedBucket = buckets[1];
    const missing = await page.request.get(origin + '/api/files/' + pdfId);
    assert.equal(missing.status(), 502);
    assert.match((await missing.json()).error, /프로젝트 자료/);
    const failedPreview = await page.request.head(
      origin + '/api/files/' + file.artcl_idntfr + '/preview',
    );
    assert.equal(failedPreview.status(), 502);
    assert.match(
      decodeURIComponent(failedPreview.headers()['x-cibo-storage-error']),
      /프로젝트 자료/,
    );

    assert.equal(
      (await page.request.get(origin + '/api/files/' + legacyId)).status(),
      200,
    );
  },
);
