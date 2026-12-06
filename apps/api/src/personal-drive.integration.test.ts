import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test('personal drive plugin uses an owned folder for browsing, uploads and cross-storage search', { timeout: 90000 }, async (t) => {
  for (const value of [process.env.DATABASE_URL, process.env.S3_ENDPOINT])
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(value!).hostname));
  const schema = 'personal_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + schema });
  t.after(async () => { await db.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end(); });
  await migrate(db);
  const { rows: [root] } = await db.query('SELECT artcl_idntfr AS id FROM doc_artcl WHERE up_artcl_idntfr IS NULL');
  await db.query("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key) VALUES(1,$1,'budget-team.md',$2)",
    [root.id, randomUUID()]);

  const folder = (id: string, name: string, parent?: string) => ({
    id, name, folder: {}, parentReference: parent ? { id: parent } : undefined,
  });
  const file = (id: string, name: string, parent: string) => ({
    id, name, file: {}, size: 7, parentReference: { id: parent }, webUrl: 'https://onedrive.live.com/?id=' + id,
  });
  const items = new Map<string, ReturnType<typeof folder> | ReturnType<typeof file>>([
    ['root', folder('root', 'OneDrive')], ['chosen', folder('chosen', '문서', 'root')],
    ['other', folder('other', '범위 밖', 'root')], ['inside', file('inside', 'budget-personal.txt', 'chosen')],
    ['excluded', file('excluded', 'budget-outside.txt', 'other')],
  ]);
  let uploaded = false, attempts = 0;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === 'https://login.microsoftonline.com') {
      attempts++;
      const body = init?.body as URLSearchParams;
      assert.equal(body.get('code'), 'fixture-code');
      assert.ok(body.get('code_verifier'));
      return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 });
    }
    assert.equal(url.origin, 'https://graph.microsoft.com');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-access');
    const path = decodeURIComponent(url.pathname);
    if (path === '/v1.0/me/drive/root') return Response.json(items.get('root'));
    if (path.endsWith('/children')) {
      const id = path.split('/').at(-2);
      return Response.json({ value: [...items.values()].filter((item) => item.parentReference?.id === id) });
    }
    if (path.includes('/chosen/search(')) {
      // The server must discard results outside the selected subtree even if a provider returns them.
      return Response.json({ value: [items.get('inside'), items.get('excluded'), file('throttled', 'budget-unverified.txt', 'chosen')] });
    }
    if (path.endsWith('/items/throttled')) return Response.json({}, { status: 429 });
    if (path === '/v1.0/me/drive/items/chosen:/uploaded.txt:/content') {
      assert.equal(init?.method,'PUT');
      assert.equal(url.searchParams.get('@microsoft.graph.conflictBehavior'),'fail');
      assert.equal(await new Response(init?.body).text(), 'fixture upload');
      const added = file('uploaded', 'uploaded.txt', 'chosen');
      items.set(added.id, added);
      uploaded = true;
      return Response.json(added, { status: 201 });
    }
    const found = items.get(path.split('/').at(-1)!);
    return found ? Response.json(found) : Response.json({}, { status: 404 });
  };

  const serverEnv = {
    ...process.env, CIBO_STORAGE_BINDING_MODE: 'managed', CIBO_STORAGE_MASTER_KEY: '2'.repeat(64),
    CIBO_ONEDRIVE_CLIENT_ID: 'fixture-app', CIBO_ONEDRIVE_CLIENT_SECRET: 'fixture-client-secret',
  };
  const storage = objectStorage(serverEnv, db);
  t.after(() => storage.closeStorage());
  const app = express(), server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  app.use('/api', driveRouter({
    ...storage, db, origin, serverEnv, clientId: 'cibo-fixture', masterSubject: 'account-a',
    personalDriveFetch: mock, verify: async (subject) => ({ subject, email: subject + '@example.test' }),
  }));
  app.use(express.static('apps/web/out'));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const owner = await browser.newContext();
  const other = await browser.newContext();
  const login = async (context: typeof owner, subject: string) =>
    context.request.post(origin + '/api/login', { headers: { Origin: origin }, data: { credential: subject } });
  assert.equal((await login(owner, 'account-a')).status(), 204);
  assert.equal((await login(other, 'account-b')).status(), 204);
  await db.query("UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='account-b'");
  await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'admin' FROM user_acnt WHERE oidc_subject='account-a'");

  const page = await owner.newPage();
  await page.route('https://login.microsoftonline.com/**', async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('scope')!, /Files\.ReadWrite/);
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    assert.equal(callback.origin, origin);
    callback.searchParams.set('state', url.searchParams.get('state')!);
    callback.searchParams.set('code', 'fixture-code');
    await route.fulfill({ status: 303, headers: { Location: callback.href } });
  });
  await page.goto(origin);
  const nav = page.locator('#desktop-sidebar');
  await nav.getByRole('button', { name:'플러그인', exact:true }).click();
  await page.getByRole('button', { name:'연결', exact:true }).click();
  await page.getByText('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.').waitFor();
  assert.equal(attempts, 1);
  const config = await owner.request.get(origin + '/api/personal-drives');
  const raw = await config.text();
  assert.ok(!raw.includes('fixture-access') && !raw.includes('fixture-refresh'));
  const [{ id }] = JSON.parse(raw).connections;
  const foreign = await other.request.get(origin + '/api/personal-drives/' + id + '/folder?select=1');
  assert.equal(foreign.status(), 404);

  await page.getByRole('button', { name:'폴더 선택', exact:true }).click();
  await page.getByRole('button', { name:'문서', exact:true }).click();
  await page.getByRole('button', { name:'이 폴더 연결', exact:true }).click();
  await page.getByRole('link', { name:'budget-personal.txt' }).waitFor();
  const opened = await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=inside', { maxRedirects:0 });
  assert.equal(opened.status(), 303);
  assert.equal(opened.headers().location,'https://onedrive.live.com/?id=inside');
  const outside = await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=excluded', { maxRedirects:0 });
  assert.equal(outside.status(), 404);

  await page.getByLabel('파일 업로드').setInputFiles({ name:'uploaded.txt', mimeType:'text/plain', buffer:Buffer.from('fixture upload') });
  await page.getByRole('link', { name:'uploaded.txt' }).waitFor();
  assert.equal(uploaded, true);
  const deniedUpload = await owner.request.post(origin + '/api/personal-drives/' + id + '/upload?folder=other&name=test.txt', {
    headers: { Origin: origin, 'Content-Type':'application/octet-stream' }, data:Buffer.from('illegal'),
  });
  assert.equal(deniedUpload.status(),404);

  await nav.getByRole('button', { name:'통합 검색', exact:true }).click();
  await page.getByRole('textbox', { name:'통합 검색어' }).fill('budget');
  await page.getByRole('button', { name:'검색', exact:true }).click();
  await page.getByRole('link', { name:'budget-team.md' }).waitFor();
  await page.getByRole('link', { name:'budget-personal.txt' }).waitFor();
  assert.equal(await page.getByRole('link', { name:'budget-outside.txt' }).count(), 0);
  assert.equal(await page.getByRole('link', { name:'budget-unverified.txt' }).count(), 0);
  await page.getByText('일부 OneDrive 검색 결과만 확인했습니다.', { exact: false }).waitFor();
  items.set('inside', file('inside', 'budget-personal.txt', 'other'));
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=inside', {maxRedirects:0})).status(), 404);
  await nav.getByRole('button', {name:'플러그인', exact:true}).click();
  await page.getByRole('button', { name:'연결 해제', exact:true }).click();
  await page.getByText('연결된 개인 드라이브가 없습니다.').waitFor();
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/folder')).status(), 404);
});
