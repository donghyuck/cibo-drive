import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import pg from 'pg';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { migrate } from './database.js';
import { extractNext } from './document-text.js';
import { createEntry } from './drive-create.js';
import { driveRouter } from './drive.js';
import { indexNext, type EmbeddingProvider } from './embeddings.js';
import { objectStorage } from './object-storage.js';

type Source = { text: string; previewUrl: string };
type Hit = Source & { fileId: string };
type Comparison = { books: { fileId: string; evidence: Source[] }[] };

test('web and MCP keep cached question vectors, evidence, and indexing in the current team and root', { timeout: 90000 }, async (t) => {
  for (const address of [process.env.DATABASE_URL!, process.env.S3_ENDPOINT!])
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(address).hostname));
  const previousCache = [process.env.CIBO_SEARCH_CACHE, process.env.CIBO_COMPARE_CACHE];
  process.env.CIBO_SEARCH_CACHE = process.env.CIBO_COMPARE_CACHE = 'true';
  t.after(() => {
    for (const [index, name] of ['CIBO_SEARCH_CACHE', 'CIBO_COMPARE_CACHE'].entries()) {
      if (previousCache[index] === undefined) delete process.env[name];
      else process.env[name] = previousCache[index];
    }
  });

  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const schema = 'team_search_' + run;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    options: '-c search_path=' + schema,
  });
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  const buckets = ['oci', 'second', 'other'].map((name) => 'search-' + name + '-' + run);
  const env: NodeJS.ProcessEnv = { ...process.env, S3_BUCKET: buckets[0] };
  for (const [index, bucket] of buckets.slice(1).entries()) {
    const prefix = 'CIBO_STORAGE_' + (index + 2) + '_S3_';
    env[prefix + 'BUCKET'] = bucket;
    for (const name of ['ENDPOINT', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'])
      env[prefix + name] = process.env['S3_' + name];
  }
  const storage = objectStorage(env, db);
  const createdBuckets: string[] = [];
  t.after(async () => {
    try {
      for (const Bucket of createdBuckets) {
        const { Contents } = await storage.s3.send(new ListObjectsV2Command({ Bucket }));
        for (const { Key } of Contents ?? [])
          await storage.s3.send(new DeleteObjectCommand({ Bucket, Key }));
        await storage.s3.send(new DeleteBucketCommand({ Bucket }));
      }
    } finally {
      storage.closeStorage();
    }
  });
  for (const Bucket of buckets) {
    await storage.s3.send(new CreateBucketCommand({ Bucket }));
    createdBuckets.push(Bucket);
  }
  await migrate(db);
  const { rows: [{ id: account }] } = await db.query(
    `INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd)
      VALUES('https://accounts.google.com','team-user','team-user@example.test','active','viewer')
      RETURNING acnt_idntfr AS id`,
  );
  await db.query("INSERT INTO doc_space(doc_space_idntfr,doc_space_nm) VALUES(2,'B팀')");
  await db.query(
    `INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn)
      VALUES($1,1,'admin',true),($1,2,'admin',false)`,
    [account],
  );
  const { rows: [{ id: rootA }] } = await db.query(
    'SELECT artcl_idntfr AS id FROM doc_artcl WHERE storage_id=1 AND up_artcl_idntfr IS NULL',
  );
  async function addRoot(space: number, name: string) {
    const { rows: [{ storageId }] } = await db.query(
      `INSERT INTO object_storage(display_name,connection_state,owner_space_idntfr)
        VALUES($1,'active',$2) RETURNING storage_id AS "storageId"`,
      [name, space],
    );
    const { rows: [{ id }] } = await db.query(
      'INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES($1,$2,$3) RETURNING artcl_idntfr AS id',
      [space, storageId, name],
    );
    return { id: id as string, storageId };
  }
  const extraA = await addRoot(1, 'A팀 별도 저장소');
  const rootB = await addRoot(2, 'B팀 전용 저장소');
  async function seed(space: number, root: string, type: string, text: string, name = type + '.md') {
    const body = '# 아틀라스\n\n' + text;
    const file = await createEntry({ ...storage, db }, { id: account, space_id: space }, root, name, Buffer.from(body));
    await db.query(
      'UPDATE doc_artcl SET manual_doc_type=$2,project_nm=$3 WHERE artcl_idntfr=$1',
      [file.id, type, '아틀라스'],
    );
    return { id: file.id as string, text, body };
  }
  const docsA = [
    await seed(1, rootA, 'proposal', 'A팀 검수 기한은 납품 후 10일입니다.'),
    await seed(1, extraA.id, 'meeting', 'A팀 검수 기한은 납품 후 7일로 단축합니다.'),
  ];
  const docsB = [
    await seed(2, rootB.id, 'proposal', 'B팀 검수 기한은 납품 후 21일입니다.'),
    await seed(2, rootB.id, 'meeting', 'B팀 검수 기한은 납품 후 14일로 단축합니다.'),
  ];
  const failed = await createEntry(
    { ...storage, db }, { id: account, space_id: 1 },
    extraA.id, 'a-index-failure.md', Buffer.from('색인 실패 상태 시험 문서'),
  );
  let questions = 0;
  const embeddings: EmbeddingProvider = {
    model: 'text-embedding-3-small@1536',
    async embed(input, scope) {
      if (scope?.purpose === 'web' || scope?.purpose === 'mcp') questions++;
      return input.map(() => Array(1536).fill(0.25));
    },
  };
  while (await extractNext(db, async (key, id, tx) => {
    const { s3, bucket } = await storage.resolveStorage(id, tx);
    return (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body as Readable;
  })) {}
  await db.query(
    "UPDATE doc_artcl_txt SET prcs_stts_cd='failed', fail_rsn='fixture-internal-detail' WHERE artcl_idntfr=$1",
    [failed.id],
  );
  while (await indexNext(db, embeddings)) {}
  assert.deepEqual((await db.query(
    `SELECT prcs_stts_cd,idx_stts_cd,count(*)::int AS total
     FROM doc_artcl_txt WHERE artcl_idntfr=ANY($1::uuid[]) GROUP BY 1,2`,
    [[...docsA, ...docsB].map((doc) => doc.id)],
  )).rows, [{ prcs_stts_cd: 'ready', idx_stts_cd: 'ready', total: 4 }]);

  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  app.use('/api', driveRouter({
    ...storage, db, origin, embeddings, clientId: 'fixture', masterSubject: 'operator',
    verify: async (subject) => ({ subject, email: subject + '@example.test' }),
  }));
  app.use(express.static('apps/web/out'));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  function web(context: BrowserContext, path: string, data?: object) {
    const headers = { Origin: origin };
    return data === undefined
      ? context.request.get(origin + '/api/' + path, { headers })
      : context.request.post(origin + '/api/' + path, { headers, data });
  }
  async function login(space: number) {
    const context = await browser.newContext();
    await context.route('https://accounts.google.com/**', (route) => route.abort());
    assert.equal((await web(context, 'login', { credential: 'team-user' })).status(), 204);
    assert.equal((await web(context, 'teams/active', { spaceId: space })).status(), 204);
    return context;
  }
  async function mcp(context: BrowserContext) {
    const credential = await web(context, 'mcp-tokens', { name: 'Team search acceptance' });
    assert.equal(credential.status(), 201);
    const client = new Client({ name: 'team-search-acceptance', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + (await credential.json()).token } },
    }));
    t.after(() => client.close());
    return client;
  }
  const a = await login(1), b = await login(2);
  const clientA = await mcp(a), clientB = await mcp(b);
  const question = '아틀라스 사업의 검수 기한은 제안요청서와 최근 회의록에서 어떻게 다른가요?';
  const find = (client: Client, compare: boolean, folderId?: string) => client.callTool({
    name: compare ? 'compare_documents' : 'search_passages',
    arguments: { question, folderId, ...(compare && { responseMode: 'compact' }) },
  });
  const flatten = (value: unknown, compare: boolean): Hit[] => compare
    ? (value as Comparison).books.flatMap((doc) => doc.evidence.map((hit) => ({ ...hit, fileId: doc.fileId })))
    : (value as { results: Hit[] }).results;
  function assertSources(hits: Hit[], expected: typeof docsA) {
    assert.deepEqual(new Set(hits.map((hit) => hit.fileId)), new Set(expected.map((doc) => doc.id)));
    for (const doc of expected) {
      const source = hits.find((hit) => hit.fileId === doc.id && hit.text.includes(doc.text));
      assert.ok(source, '문서 실제 근거가 포함되어야 합니다.');
      assert.equal(new URL(source.previewUrl).searchParams.get('file'), doc.id);
    }
  }
  async function checkSearch(context: BrowserContext, client: Client, expected: typeof docsA, folderId?: string) {
    for (const compare of [false, true]) {
      const response = await web(context, 'search/passages', { question, compare, folderId });
      assert.equal(response.status(), 200, await response.text());
      assert.equal(response.headers()['cache-control'], 'private, no-store');
      assertSources(flatten(await response.json(), compare), expected);
      const result = await find(client, compare, folderId);
      assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
      assertSources(flatten(result.structuredContent, compare), expected);
    }
  }
  for (const [context, client, docs] of [[a, clientA, docsA], [b, clientB, docsB]] as const) {
    const before = questions;
    await checkSearch(context, client, docs);
    assert.equal(questions - before, 4);
    await checkSearch(context, client, docs);
    assert.equal(questions - before, 4, '팀의 반복 웹·MCP 질문은 벡터 캐시를 사용해야 합니다.');
    assert.equal(await (await web(context, 'files/' + docs[0].id)).text(), docs[0].body);
  }
  // Cached vectors remain useful, but document access must change immediately.
  const warmed = questions;
  await db.query(`INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete)
    VALUES($1,1,'blocked',false,false,false)`,[extraA.id]);
  for (const compare of [false,true]) {
    const result = await find(clientA,compare);
    assertSources(flatten(result.structuredContent,compare),[docsA[0]]);
    assert.ok(!JSON.stringify(result.content).includes(docsA[1].text));
    const webResult = await web(a,'search/passages',{question,compare});
    assertSources(flatten(await webResult.json(),compare),docsA);
  }
  await checkSearch(b,clientB,docsB);
  await db.query('DELETE FROM ai_folder_policy WHERE folder_id=$1',[extraA.id]);
  await checkSearch(a,clientA,docsA);
  assert.equal(questions,warmed);
  async function submitQuestion(page: Page) {
    const input = page.getByLabel('내 문서에 질문하기');
    await input.fill(question);
    const response = page.waitForResponse((res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/search/passages');
    await input.press('Enter');
    return response;
  }
  async function openComparison(context: BrowserContext, docs: typeof docsA, otherDocs: typeof docsA) {
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('#desktop-sidebar .secondary-search-tools summary').click();
    await page.getByRole('button', { name: '지식 검색', exact: true }).click();
    await page.getByRole('button', { name: '문서 비교' }).click();
    assert.equal((await submitQuestion(page)).status(), 200);
    for (const doc of docs) {
      await page.locator('.evidence-turn a[href*="file=' + doc.id + '"]').first().waitFor();
      assert.ok(await page.getByText(doc.text, { exact: false }).first().isVisible());
    }
    for (const doc of otherDocs) {
      assert.equal(await page.locator('.evidence-turn a[href*="file=' + doc.id + '"]').count(), 0);
      assert.equal(await page.getByText(doc.text, { exact: false }).count(), 0);
    }
    return page;
  }
  const searchA = await openComparison(a, docsA, docsB);
  await openComparison(b, docsB, docsA);
  await checkSearch(a, clientA, [docsA[0]], rootA);
  await checkSearch(a, clientA, [], rootB.id);
  assert.equal((await web(b, 'files/' + docsA[0].id + '/text')).status(), 404);

  const index = async (context: BrowserContext, root = '') => {
    const response = await web(context, 'team/indexing' + (root ? '?root=' + root : ''));
    assert.equal(response.status(), 200, await response.text());
    assert.equal(response.headers()['cache-control'], 'private, no-store');
    return await response.json() as { totals: object; entries: { id: string; name: string; reason: string | null }[] };
  };
  const overview = await index(a);
  assert.deepEqual(overview.totals, { ready: 2, extraction_failed: 1 });
  assert.deepEqual(new Set(overview.entries.map((row) => row.id)), new Set([...docsA.map((doc) => doc.id), failed.id]));
  assert.ok(overview.entries.every((row) => row.reason === null));
  assert.ok(!Object.hasOwn(overview, 'usage'));
  assert.deepEqual((await index(b)).totals, { ready: 2 });
  assert.deepEqual((await index(a, extraA.id)).totals, { ready: 1, extraction_failed: 1 });
  assert.equal((await web(a, 'team/indexing?root=' + rootB.id)).status(), 404);
  assert.equal((await web(a, 'admin/indexing')).status(), 403);

  const page = await a.newPage();
  await page.goto(origin);
  await page.locator('#desktop-sidebar summary[aria-label="계정 메뉴"]').click();
  await page.getByRole('button', { name: '설정', exact: true }).click();
  await page.getByRole('navigation', { name: '설정 메뉴' })
    .getByRole('button', { name: 'RAG 색인', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '시스템 색인', exact: true }).count(), 0);
  const panel = page.locator('.index-operations');
  await panel.getByRole('region', { name: '전체 문서 색인 상태' }).waitFor();
  const roots = panel.getByRole('combobox', { name: '저장소 루트' });
  assert.equal(await roots.getByRole('option').count(), 3);
  assert.equal(await roots.getByRole('option', { name: 'B팀 전용 저장소' }).count(), 0);
  await roots.selectOption(extraA.id);
  await panel.getByText('a-index-failure.md', { exact: true }).waitFor();
  await panel.getByText(/본문 추출 실패/).waitFor();
  assert.match(await panel.getByRole('region', { name: '선택한 루트의 색인 상태' }).innerText(), /실패\s+1개/);
  assert.equal(await panel.getByText('proposal.md', { exact: true }).count(), 0);
  assert.equal(await panel.getByText('fixture-internal-detail', { exact: true }).count(), 0);

  assert.equal(await panel.getByRole('button',{name:/재시도/}).count(),0);
  assert.equal(await page.getByRole('button',{name:'팀 색인',exact:true}).count(),0);
  assert.equal((await web(a,'admin/indexing/usage')).status(),403);
  const failureCard=panel.getByRole('button',{name:/^실패/});
  await failureCard.click();
  await panel.getByText('1–1 / 전체 1개').waitFor();
  assert.equal(await panel.locator('.operation-index-rows li').count(),1);
  await panel.getByText('a-index-failure.md',{exact:true}).waitFor();
  await panel.getByRole('button',{name:/^완료/}).click();
  await panel.getByText('a-index-failure.md',{exact:true}).waitFor({state:'hidden'});
  assert.equal(await panel.locator('.operation-index-rows li').count(),1);
  await panel.getByRole('button',{name:/^완료/}).click();
  await panel.getByText('1–2 / 전체 2개').waitFor();
  assert.equal((await web(a,'team/indexing?status=bogus')).status(),400);
  // Remove A's root access without touching the team membership or cached vector.
  await db.query('UPDATE object_storage SET owner_space_idntfr=2 WHERE storage_id=$1', [extraA.storageId]);
  const warm = questions;
  await checkSearch(a, clientA, [docsA[0]]);
  assert.equal(questions, warm);
  assert.equal((await web(a, 'files/' + docsA[1].id + '/text')).status(), 404);
  await panel.getByRole('button', { name: '새로고침', exact: true }).click();
  await panel.getByRole('alert').filter({ hasText: '저장소 루트를 찾을 수 없습니다.' }).waitFor();
  assert.equal(await panel.getByText('a-index-failure.md', { exact: true }).count(), 0);
  await panel.getByText('proposal.md', { exact: true }).waitFor();
  assert.equal(await roots.getByRole('option', { name: 'A팀 별도 저장소' }).count(), 0);

  await db.query("UPDATE doc_space_acs_authrt SET team_role_cd='viewer' WHERE acnt_idntfr=$1 AND doc_space_idntfr=1", [account]);
  assert.equal((await web(a, 'team/indexing')).status(), 403);
  await checkSearch(a, clientA, [docsA[0]]);
  // The same logged-in browser and MCP connection must observe the revocation.
  await db.query('DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=1', [account]);
  for (const compare of [false, true]) {
    const denied = await web(a, 'search/passages', { question, compare });
    assert.equal(denied.status(), 403);
    assert.deepEqual(Object.keys(await denied.json()), ['error']);
    await assert.rejects(find(clientA, compare), { code: 403 });
  }
  assert.equal((await web(a, 'team/indexing')).status(), 403);
  assert.equal((await web(a, 'files/' + docsA[0].id + '/text')).status(), 403);
  assert.equal((await submitQuestion(searchA)).status(), 403);
  await searchA.locator('.evidence-turn').getByText(/접근 권한이 없습니다/).waitFor();
  assert.equal(await searchA.locator('.evidence-turn a[href*="file="]').count(), 0);
  await checkSearch(b, clientB, docsB);
  assert.equal(questions, warm, '권한이 남은 팀은 같은 캐시를 계속 사용합니다.');
  assert.deepEqual((await index(b, rootB.id)).totals, { ready: 2 });
});
