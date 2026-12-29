import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test(
  'MYBOX: browser, SVN notice, labels and agent permissions',
  { timeout: 60000 },
  async (t) => {
    for (const value of [process.env.DATABASE_URL, process.env.S3_ENDPOINT])
      assert.ok(['127.0.0.1', 'localhost'].includes(new URL(value!).hostname));
    const schema = 'mybox_' + randomUUID().replaceAll('-', '');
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
    await migrate(db);
    await migrate(db);
    const token = 'mybox-test-only';
    const item = (
      resourceId: string,
      parentId: string,
      name: string,
      type = 'folder',
    ) => ({
      resourceId,
      parentId,
      name,
      type,
      size: 4,
      modifiedAt: '2026-12-11T00:00:00Z',
    });
    const nodes = [
      item('allowed', 'home', '테스트 폴더'),
      item('other', 'home', '기타'),
      item('child', 'allowed', '하위'),
      item('secret', 'other', 'outside.txt', 'file'),
      item('doc', 'child', 'report.txt', 'file'),
    ];
    const uploads: string[] = [];
    const payloads = new Map([['doc', 'test']]);
    let moving = false;
    const mock: typeof fetch = async (url, init) => {
      const u = new URL(String(url)),
        path = decodeURIComponent(u.pathname);
      if (u.host === 'storage.mybox.naver.com') {
        assert.equal(new Headers(init?.headers).has('Authorization'), false);
        if (path === '/read') {
          if (moving) nodes[4].parentId = 'other';
          return new Response(payloads.get(u.searchParams.get('id') ?? 'doc')!);
        }
        const part = (init?.body as FormData).get('Filedata') as File;
        uploads.push(part.name);
        assert.equal(await part.text(), 'text');
        return new Response('{}', { status: 201 });
      }
      assert.equal(u.origin, 'https://open-api.mybox.naver.com');
      assert.equal(
        new Headers(init?.headers).get('Authorization'),
        'Bearer ' + token,
      );
      if (path === '/v1/drive/storage')
        return Response.json({ quotaBytes: 300000 });
      if (path === '/v1/drive/resources')
        return Response.json({
          resources: nodes.filter((r) => r.parentId === 'home'),
        });
      if (path.startsWith('/v1/drive/resources/')) {
        const found = nodes.find((r) => r.resourceId === path.split('/').pop());
        return found
          ? Response.json(found)
          : new Response(null, { status: 404 });
      }
      if (path.startsWith('/v1/drive/folders/'))
        return Response.json({
          resources: nodes.filter((r) => r.parentId === path.split('/')[4]),
        });
      if (path === '/v1/search/resources/files') {
        assert.equal(u.searchParams.get('parentPath'), '/테스트 폴더/');
        return Response.json({
          resources: [{ resourceId: 'secret' }, { resourceId: 'doc' }],
        });
      }
      if (path.startsWith('/v1/drive/files/') && path.endsWith('/download'))
        return Response.json({
          downloadUrl:
            'https://storage.mybox.naver.com/read?id=' + path.split('/')[4],
        });
      if (path === '/v1/drive/files') {
        const v = JSON.parse(String(init?.body));
        assert.equal(v.isOverwrite, false);
        assert.equal(v.parentId, 'child');
        if (v.fileName === 'report.txt')
          return new Response(null, { status: 409 });
        return Response.json({
          uploadUrl: 'https://storage.mybox.naver.com/put',
        });
      }
      throw Error(path);
    };
    const serverEnv = {
      ...process.env,
      CIBO_STORAGE_BINDING_MODE: 'managed',
      CIBO_STORAGE_MASTER_KEY: '2'.repeat(64),
    };
    const storage = objectStorage(serverEnv, db);
    t.after(() => storage.closeStorage());
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        serverEnv,
        clientId: 'test',
        masterSubject: 'owner',
        personalDriveFetch: mock,
        verify: async (subject) => ({
          subject,
          email: subject + '@example.test',
        }),
      }),
    );
    app.use(express.static('apps/web/out'));
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(() => browser.close());
    const owner = await browser.newContext({locale:'ko-KR'}),
      other = await browser.newContext({locale:'ko-KR'});
    const headers = { Origin: origin },
      api = origin + '/api/',
      base = api + 'personal-drives/';
    for (const [ctx, subject] of [
      [owner, 'owner'],
      [other, 'other'],
    ] as const) {
      assert.equal(
        (
          await ctx.request.post(api + 'login', {
            headers,
            data: { credential: subject },
          })
        ).status(),
        204,
      );
    }
    await db.query(
      "UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='other'",
    );
    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'admin' FROM user_acnt WHERE oidc_subject='owner'",
    );
    const page = await owner.newPage();
    page.setDefaultTimeout(6000);
    const btn = (name: string) =>
      page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page
      .locator('#desktop-sidebar')
      .getByRole('button', { name: '플러그인', exact: true })
      .click();
    await btn('NAVER MYBOX 연결').click();
    const shot = async (name: string) => {
      if (process.env.MYBOX_SHOTS)
        await page.screenshot({
          path: process.env.MYBOX_SHOTS + '/' + name + '.png',
          animations: 'disabled',
        });
    };
    await shot('connect');
    await page.getByLabel('개인 액세스 토큰', { exact: true }).fill(token);
    await btn('연결 후 폴더 선택').click();
    const otherRootNotice = page.getByText('이 폴더는 다른 시작 폴더의 SVN 연결에 포함되어 있습니다.', { exact: true });
    await btn('테스트 폴더').waitFor();
    assert.equal(await otherRootNotice.count(), 0);
    await btn('테스트 폴더').click();
    await btn('이 폴더 연결').and(page.locator(':enabled')).waitFor();
    assert.equal(await otherRootNotice.count(), 0);
    await btn('이 폴더 연결').click();
    await btn('하위').waitFor();
    assert.equal(await otherRootNotice.count(), 0);
    assert.equal(await btn('SVN 연결').count(), 0);
    await btn('하위').click();
    await btn('report.txt').waitFor();
    assert.equal(await otherRootNotice.count(), 0);
    assert.equal(await btn('SVN 연결').count(), 0);
    await btn('report.txt 작업').click();
    await page.getByRole('link', { name: '다운로드', exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLElement>('.pd-row-actions:popover-open')
          ?.style.left,
    );
    await shot('mybox-open');
    await btn('미리보기').click();
    await page.getByRole('dialog').getByText('test', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByLabel('파일 업로드', { exact: true }).setInputFiles(
      ['신규.txt', '두번째.txt'].map((name) => ({
        name,
        mimeType: 'text/plain',
        buffer: Buffer.from('text'),
      })),
    );
    await page
      .getByText('2개 파일을 업로드했습니다.', { exact: true })
      .waitFor();
    assert.deepEqual(uploads, ['신규.txt', '두번째.txt']);
    const catalog = await (await owner.request.get(base)).json();
    assert.ok(!JSON.stringify(catalog).includes(token));
    const drive = catalog.connections[0].id,
      root = 'allowed',
      url = base + 'mybox/' + drive;
    const post = (url: string, data: object) =>
      owner.request.post(url, { headers, data });
    const open = await owner.request.get(url + '/open?root=allowed&item=doc', {
      maxRedirects: 0,
    });
    assert.equal(open.status(), 200);
    assert.equal(await open.text(), 'test');
    assert.equal(
      (
        await owner.request.get(url + '/open?root=allowed&item=secret', {
          maxRedirects: 0,
        })
      ).status(),
      404,
    );
    const folder = url + '/folder?root=allowed&folder=child';
    assert.equal((await (await owner.request.get(folder)).json()).svnBlocked, true);
    assert.equal((await other.request.get(folder)).status(), 404);
    assert.equal(
      (
        await owner.request.get(url + '/folder?root=allowed&folder=other')
      ).status(),
      404,
    );
    assert.equal(
      (
        await owner.request.get(url + '/download?root=allowed&item=secret')
      ).status(),
      404,
    );
    assert.equal(
      await (
        await owner.request.get(url + '/download?root=allowed&item=doc')
      ).text(),
      'test',
    );
    const labels = api + 'labels',
      target = '?provider=mybox&drive=' + drive + '&root=allowed&item=';
    const l = await (
      await post(labels, {
        label: {
          name: '업무',
          color: 'blue',
          aliases: ['work'],
          inherit: true,
          description: '',
        },
      })
    ).json();
    assert.equal(
      (
        await owner.request.put(labels + '/assignment' + target + root, {
          headers,
          data: { id: l.id, assigned: true, revision: 1 },
        })
      ).status(),
      200,
    );
    assert.equal(
      (await (await owner.request.get(labels + target + 'doc')).json())
        .labels[0].inherited,
      true,
    );
    const mcp = await (
      await post(api + 'mcp-tokens', { name: 'mybox', approveOriginals: false })
    ).json();
    await db.query('UPDATE mcp_acs_tkn SET wrt_aprv_yn=true');
    const client = new Client({ name: 'mybox-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(api + 'mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + mcp.token } },
      }),
    );
    t.after(() => client.close());
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args });
    const list = async () =>
      (
        (await call('list_mybox_folders')).structuredContent as {
          folders: unknown[];
        }
      ).folders;
    assert.equal((await list()).length, 0);
    await page
      .locator('#desktop-sidebar')
      .getByRole('button', { name: '플러그인', exact: true })
      .click();
    await btn('내 연결').click();
    await btn('MYBOX · 테스트 폴더 NAVER MYBOX 설정').click();
    const access = page.getByRole('switch', {
      name: '에이전트 조회',
      exact: true,
    });
    const creation = page.getByRole('switch', {
      name: '새 파일 생성',
      exact: true,
    });
    await access.waitFor();
    assert.equal(await access.isChecked(), false);
    assert.equal(await creation.isDisabled(), true);
    await page
      .getByText('2개 파일을 업로드했습니다.', { exact: true })
      .waitFor({ state: 'hidden', timeout: 10000 });
    await shot('settings');
    const browse = () => call('browse_mybox', { drive, root, query: 'report' });
    assert.ok((await browse()).isError);
    const grant = async (read: boolean, create: boolean, revision: number) => {
      const r = await post(url + '/access', { root, read, create, revision });
      assert.equal(r.status(), 200, await r.text());
    };
    await access.click();
    await page.waitForFunction(() =>
      document.querySelector('.mybox-permissions input:checked'),
    );
    assert.equal(await creation.isDisabled(), false);
    await page.setViewportSize({ width: 390, height: 820 });
    await shot('mobile');
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.equal((await list()).length, 1);
    assert.ok(
      JSON.stringify(
        (await call('get_label_context', { label: 'work' })).structuredContent,
      ).includes(drive),
    );
    const results = (await browse()).structuredContent;
    assert.deepEqual(
      (results!.entries as { id: string }[]).map((i) => i.id),
      ['doc'],
    );
    const read = () =>
      call('read_mybox_file', { drive, root, item: 'doc', encoding: 'text' });
    assert.ok((await read()).isError);
    assert.ok(
      (await call('prepare_mybox_download', { drive, root, item: 'doc' }))
        .isError,
    );
    assert.equal(
      (await client.listTools()).tools.some(
        (t) => t.name === 'get_original_file',
      ),
      false,
    );
    const originals = page.getByRole('switch', {
      name: 'MYBOX 원본 읽기',
      exact: true,
    });
    assert.equal(await originals.isChecked(), false);
    await originals.click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.mybox-permissions input:checked').length ===
        2,
    );
    assert.equal((await read()).structuredContent?.content, 'test');
    const write = (name: string) =>
      call('create_mybox_file', {
        drive,
        root,
        parent: 'child',
        name,
        encoding: 'text',
        content: 'text',
      });
    assert.ok((await write('new.txt')).isError);
    await creation.click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.mybox-permissions input:checked').length ===
        3,
    );
    assert.ok((await write('report.txt')).isError);
    assert.equal((await write('new.txt')).structuredContent?.created, true);
    assert.equal(uploads.length, 3);
    const ticket = async (name: string, data: object) => {
      const reply = await call(name, { drive, root, ...data });
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      assert.ok(reply._meta?.transferToken);
      assert.ok(!JSON.stringify([reply.structuredContent,reply.content]).includes(String(reply._meta.transferToken)));
      return {
        Authorization: 'Bearer ' + reply._meta!.transferToken,
      };
    };
    const transfer = api + 'mybox-transfer';
    const download = () => ticket('prepare_mybox_download', { item: 'doc' });
    const fetchOnce = await download();
    assert.equal(
      await (await owner.request.get(transfer, { headers: fetchOnce })).text(),
      'test',
    );
    assert.equal(
      (await owner.request.get(transfer, { headers: fetchOnce })).status(),
      403,
    );
    const upload = () =>
      ticket('prepare_mybox_upload', {
        parent: 'child',
        name: 'safe.txt',
        size: 4,
        sha256: createHash('sha256').update('text').digest('hex'),
      });
    const send = async (data: string) =>
      owner.request.put(transfer, {
        headers: {
          ...(await upload()),
          'Content-Type': 'application/octet-stream',
        },
        data: Buffer.from(data),
      });
    assert.equal((await send('fail')).status(), 400);
    assert.equal((await send('text')).status(), 201);
    assert.equal(uploads.length, 4);
    const pending = await download();
    moving = true;
    assert.ok((await read()).isError);
    moving = false;
    nodes[4].parentId = 'child';
    await grant(true, true, 5);
    assert.ok((await read()).isError);
    assert.equal((await list()).length, 1);
    assert.equal(
      (await write('write-only.txt')).structuredContent?.created,
      true,
    );
    assert.equal(
      (await db.query('SELECT original_read_yn FROM mcp_acs_tkn')).rows[0]
        .original_read_yn,
      false,
    );
    await grant(false, false, 6);
    assert.equal(
      (await owner.request.get(transfer, { headers: pending })).status(),
      404,
    );
    assert.ok((await read()).isError);
    assert.ok((await write('denied.txt')).isError);
    assert.equal((await list()).length, 0);
    assert.equal(
      (await post(url + '/root', { folder: 'other', replace: root })).status(),
      200,
    );
    assert.equal((await owner.request.get(folder)).status(), 404);
    assert.equal(
      (
        await owner.request.delete(url + '/root?root=other', { headers })
      ).status(),
      200,
    );
    const expiry=new Date(Date.now()+6*86400000).toISOString();
    const extra=await (await post(base+'mybox',{token,expiresAt:expiry})).json();
    const extraUrl=base+'mybox/'+extra.id;
    const withRoot=await (await post(extraUrl+'/root',{folder:root})).json();
    const granted=await (await post(extraUrl+'/access',{root,read:true,create:false,revision:withRoot.revision})).json();
    const notices=await (await owner.request.get(base+'auth-notices')).json();
    assert.ok(notices.some((n:any)=>n.id===extra.id&&n.auth.state==='expiring'));
    assert.ok(!(await (await other.request.get(base+'auth-notices')).json()).some((n:any)=>n.id===extra.id));
    const renewed=await post(base+'mybox',{token,renew:extra.id,revision:granted.revision,confirmLinkedFolders:true,expiresAt:new Date(Date.now()+30*86400000).toISOString()});
    assert.equal(renewed.status(),200,await renewed.text());
    const restored=await renewed.json();assert.equal(restored.id,extra.id);assert.deepEqual(restored.roots,granted.roots);assert.deepEqual(restored.grants,granted.grants);assert.equal(restored.auth.state,'ok');
    assert.equal((await owner.request.delete(base+extra.id,{headers})).status(),204);
    const newConnection = await post(base + 'mybox', {
      token,
      replace: drive,
      revision: 9,
    });
    assert.equal(newConnection.status(), 201);
    const replacement = await newConnection.json();
    assert.deepEqual(replacement.roots, []);
    assert.deepEqual(replacement.grants, []);
    assert.notEqual(replacement.id, drive);
    assert.equal(
      (await owner.request.delete(base + replacement.id, { headers })).status(),
      204,
    );
    assert.equal(
      (await db.query('SELECT * FROM personal_item_label')).rowCount,
      0,
    );
  },
);
