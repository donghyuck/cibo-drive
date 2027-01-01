import {execFileSync} from 'node:child_process';
import {checkUploadBatch} from './upload-batch.fixture.test.js';
import { sealSecret } from '../../../scripts/recovery/storage.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test(
  'Google Drive: OAuth, scoped browser, pagination, refresh, revocation and disconnect',
  { timeout: 60000 },
  async (t) => {
    const connectionString = process.env.DATABASE_URL!;
    for (const value of [connectionString, process.env.S3_ENDPOINT!])
      assert.ok(['localhost', '127.0.0.1'].includes(new URL(value).hostname));
    const schema = 'gdrive_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString,
      options: '-c search_path=' + schema,
    });
    t.after(async () => {
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(db);
    await migrate(db);
    const env = {
      ...process.env,
      CIBO_STORAGE_BINDING_MODE: 'managed',
      CIBO_STORAGE_MASTER_KEY: 'c'.repeat(64),
      CIBO_GOOGLE_DRIVE_CLIENT_ID: 'gdrive-demo',
      CIBO_GOOGLE_DRIVE_CLIENT_SECRET: 'fixture-secret',
    };
    const storage = objectStorage(env, db);
    t.after(() => storage.closeStorage());
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    // Keep the test server socket alive while the browser exercises the background job.
    server.keepAliveTimeout = 60_000;
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const scope = 'https://www.googleapis.com/auth/drive.readonly';
    const folder = 'application/vnd.google-apps.folder';
    const make = (
      id: string,
      name: string,
      parent?: string,
      mimeType = folder,
    ) => ({
      id,
      name,
      mimeType,
      parents: parent ? [parent] : undefined,
      trashed: false,
      version: '1',
      capabilities: {
        canListChildren: true,
        canAddChildren: true,
        canRename: id==="child",canTrash:id==="child",
        canEdit: id !== 'shared',
        canDownload: true,
      },
      size: '5260',
      sha256Checksum: createHash('sha256')
        .update(Buffer.alloc(5260))
        .digest('hex'),
      createdTime: '2026-12-14T01:02:03Z',
      modifiedTime: '2026-12-14T01:02:03Z',
    });
    const items = [
      make('my', '내 드라이브'),
      make('project', '업무 프로젝트', 'my'),
      make('other', '다른 프로젝트', 'my'),
      make('secret', '숨김.xlsx', 'other', 'application/octet-stream'),
      make('docs', '설계', 'project'),
      make('shared', '요구사항.xlsx', 'project', 'application/octet-stream'),
      make('child', '설계서.docx', 'docs', 'application/octet-stream'),
      make(
        'shortcut',
        '외부 바로가기',
        'project',
        'application/vnd.google-apps.shortcut',
      ),
    ];
    const workbookBytes=execFileSync('python3',['-c',`
import zipfile,io,sys
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 z.writestr('xl/workbook.xml','<workbook xmlns:r="urn:rel"><sheets><sheet name="일정" r:id="s"/></sheets></workbook>')
 z.writestr('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>')
 z.writestr('xl/worksheets/sheet1.xml','<worksheet><sheetData><row r="1"><c r="A1"><v>작업명</v></c><c r="B1"><v>계획 완료</v></c><c r="C1"><v>담당자</v></c><c r="D1"><v>진척률</v></c></row><row r="2"><c r="A2"><v>SSO 시험</v></c><c r="B2"><v>2026-12-12</v></c><c r="C2"><v>담당A</v></c><c r="D2"><v>0.45</v></c></row><row r="3" hidden="1"><c r="A3"><v>SSO hidden-secret</v></c></row></sheetData></worksheet>')
sys.stdout.buffer.write(b.getvalue())
`]);
    let upgradedAccount = 'different';
    let delayList = false;
    let challenge = '',
      refreshed = 0,
      exchanges = 0,
      revoked = false,
      partial = false,
      extra = false,
      moveDuringRead = false,
      removeDuringRead = false;
    let allowUpload!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowUpload = resolve;
    });
    let uploadCount = 0;
    const mock: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      if (u.href === 'https://oauth2.googleapis.com/token') {
        const body = init!.body as URLSearchParams;
        assert.equal(body.get('client_secret'), 'fixture-secret');
        if (body.get('grant_type') === 'refresh_token') {
          if(body.get('refresh_token')==='denied-refresh')return Response.json({error:'invalid_grant'},{status:400});
          assert.equal(body.get('refresh_token'), 'refresh-private');
          refreshed++;
          return Response.json({ access_token: 'now-valid', expires_in: 3600 });
        }
        if (body.get('code') === 'upgrade' || body.get('code')==='renew') {
          return Response.json({
            access_token: 'write-fixture',
            refresh_token: 'write-refresh',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/drive',
            ...(body.get('code')==='renew'?{refresh_token_expires_in:6*86400}:{})
          });
        }
        exchanges++;
        assert.equal(
          createHash('sha256')
            .update(body.get('code_verifier')!)
            .digest('base64url'),
          challenge,
        );
        assert.equal(
          body.get('redirect_uri'),
          origin + '/api/personal-drives/callback/google',
        );
        return Response.json({
          access_token: 'expired-private',
          refresh_token: 'refresh-private',
          expires_in: 5,
          scope,
        });
      }
      assert.equal(u.origin, 'https://www.googleapis.com');
      const bearer = new Headers(init?.headers).get('authorization');
      if(u.pathname==='/drive/v3/about'&&bearer==='Bearer expired-private')return Response.json({user:{permissionId:'original'}});
      assert.ok(
        bearer === 'Bearer now-valid' || bearer === 'Bearer write-fixture',
      );
      if (u.pathname === '/drive/v3/about')
        return Response.json({
          user: {
            permissionId:
              bearer === 'Bearer now-valid' ? 'original' : upgradedAccount,
          },
        });
      if (u.pathname === '/drive/v3/files' && init?.method==='POST') {
        assert.equal(bearer,'Bearer write-fixture');
        assert.deepEqual(JSON.parse(String(init.body)),{name:'신규',parents:['docs'],mimeType:folder});
        return Response.json(make('newFolder','신규','docs'));
      }
      if (u.pathname === '/upload/drive/v3/files') {
        assert.equal(bearer, 'Bearer write-fixture');
        assert.equal(init?.method, 'POST');
        assert.equal(u.searchParams.get('uploadType'), 'multipart');
        const data = Buffer.from(init?.body as Uint8Array);
        if(data.includes(Buffer.from('직접.txt'))){
          assert.ok(data.includes(Buffer.from('direct-upload')));
          assert.ok(data.includes(Buffer.from('"parents":["docs"]')));
          return Response.json(make('newFile','직접.txt','docs','text/plain'));
        }
        assert.ok(data.includes(Buffer.from('검토.txt')));
        assert.ok(data.includes(Buffer.alloc(15)));
        uploadCount++;
        await gate;
        const created = make(
          'received',
          '검토.txt',
          'docs',
          'application/octet-stream',
        );
        created.size = '15';
        created.sha256Checksum = createHash('sha256')
          .update(Buffer.alloc(15))
          .digest('hex');
        items.push(created);
        return Response.json(created);
      }
      if(u.pathname==='/drive/v3/files/child' && init?.method==='PATCH'){
        assert.equal(bearer,'Bearer write-fixture');
        assert.equal(new Headers(init.headers).get('If-Match'),'"child-tag"');
        assert.ok(['{"name":"수정.docx"}','{"trashed":true}'].includes(String(init.body)));
        return Response.json({id:'child'});
      }
      assert.equal(init?.method ?? 'GET', 'GET');
      if (revoked) return Response.json({}, { status: 401 });
      const path = u.pathname.slice('/drive/v3/files'.length);
      if(path==='/workbook'&&u.searchParams.get('alt')==='media')return new Response(new Uint8Array(workbookBytes));
      if (path) {
        const item = items.find(
          (x) => x.id === (path === '/root' ? 'my' : path.slice(1)),
        );
        return item ? Response.json(item,{headers:{etag:'"child-tag"'}}) : Response.json({}, { status: 404 });
      }
      const query = u.searchParams.get('q')!,
        parent = query.split("'")[1];
      if (delayList && parent === 'project')
        await new Promise((resolve) => setTimeout(resolve, 350));
      let files = items.filter((x) => x.parents?.[0] === parent);
      if (query.includes('and name='))
        return Response.json({
          files: files.filter((x) => x.name === query.split("'")[3]),
        });
      if (parent === 'my')
        assert.ok(query.includes("mimeType='" + folder + "'"));
      if (query.includes('mimeType='))
        files = files.filter((f) => f.mimeType === folder);
      if (query.includes('name contains'))
        files = files.filter((x) => x.name.includes('요구'));
      if (extra) files.push(items[3]);
      if (parent === 'docs' && moveDuringRead) items[4].parents = ['other'];
      if (parent === 'docs' && removeDuringRead)
        await db.query(
          "DELETE FROM personal_drive_connection WHERE provider='google'",
        );
      if (parent === 'project' && !u.searchParams.has('pageToken'))
        return Response.json({ files: [], nextPageToken: 'second' });
      return Response.json({ files, incompleteSearch: partial });
    };
    const svnItems = [
      { path: '설계', folder: true, size: 0, etag: '' },
      { path: '요구사항.xlsx', folder: false, size: 5260, etag: 'v1' },
      { path: '설계/검토.txt', folder: false, size: 15, etag: 'v2' },
    ];
    let listCalls = 0;
    let reads = 0,
      drift = false;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        serverEnv: env,
        clientId: 'fixture',
        masterSubject: 'owner',
        personalDriveFetch: mock,
        personalSvnRemote: () => ({
          snapshot: async () => ({
            uuid: 'fixture-repo',
            revision: 42,
            items: svnItems,
          }),
          submit: async () => {
            throw Error('unexpected write');
          },
          receipt: async () => undefined,
          verify: async () => {},
        }),
        personalSvnDirectories: async (address, path, username, password) => {
          assert.equal(address, 'https://example.test/svn/products');
          assert.equal(username, 'viewer');
          assert.equal(password, 'fixture-password');
          return path ? [] : ['trunk'];
        },
        personalSvnSource: (address, path, username, password) => {
          assert.equal(path, 'trunk');
          assert.equal(password, 'fixture-password');
          return {
            list: async () => {
              listCalls++;
              await new Promise((resolve) => setTimeout(resolve, 60));
              return svnItems.map((i) => ({ ...i }));
            },
            read: async (item) => {
              reads++;
              if (drift) svnItems[1].etag = 'v3';
              return Buffer.alloc(item.size);
            },
          };
        },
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
    const headers = { Origin: origin };
    for (const [context, subject] of [
      [owner, 'owner'],
      [other, 'other'],
    ] as const) {
      assert.equal(
        (
          await context.request.post(origin + '/api/login', {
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
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'admin' FROM user_acnt WHERE oidc_subject='owner' ON CONFLICT DO NOTHING",
    );
    async function registerSvn(subject: string) {
      const account = (
        await db.query(
          'SELECT acnt_idntfr FROM user_acnt WHERE oidc_subject=$1',
          [subject],
        )
      ).rows[0].acnt_idntfr;
      const id = randomUUID(),
        address = 'https://example.test/svn/products',
        username = 'viewer';
      const sealed = sealSecret(
        env,
        JSON.stringify(['personal-svn', account, id, address, username]),
        'fixture-password',
      );
      await db.query(
        'INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)',
        [id, account, address, username, sealed],
      );
      return id;
    }
    const ownSvn = await registerSvn('owner'),
      foreignSvn = await registerSvn('other');
    const base = origin + '/api/personal-drives';
    const page = await owner.newPage();
    page.setDefaultTimeout(5000);
    const shot = async (name: string) => {
      if (process.env.GDRIVE_SCREENSHOTS)
        await page.screenshot({
          path: process.env.GDRIVE_SCREENSHOTS + '/' + name + '.png',
        });
    };
    let callback = '';
    await page.route(
      'https://accounts.google.com/o/oauth2/v2/auth**',
      async (route) => {
        const q = new URL(route.request().url()).searchParams;
        assert.equal(q.get('scope'), scope);
        assert.equal(q.get('access_type'), 'offline');
        assert.equal(q.get('code_challenge_method'), 'S256');
        challenge = q.get('code_challenge')!;
        callback = q.get('redirect_uri') + '?code=test&state=' + q.get('state');
        await route.fulfill({ status: 303, headers: { Location: callback } });
      },
    );
    const btn = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const nav = page.locator('#desktop-sidebar');
    try {
      await page.goto(origin);
      await nav.getByRole('button', { name: '플러그인', exact: true }).click();
      await btn('Google Drive 연결').waitFor();
      await shot('plugins');
      await btn('Google Drive 연결').click();
      const writeOption = page.getByRole('checkbox', {
        name: '파일 업로드·폴더 생성 및 SVN 동기화 쓰기 권한 요청',
      });
      assert.equal(await writeOption.isChecked(), false);
      await writeOption.check();
      await shot('initial-write');
      await writeOption.uncheck();
      await page
        .getByRole('dialog', { name: 'Google Drive' })
        .getByRole('button', { name: '연결', exact: true })
        .click();
      await page
        .getByText('Google Drive가 연결됐습니다. 사용할 폴더를 선택하세요.')
        .waitFor();
      const catalog = await (await owner.request.get(base)).json();
      assert.equal(catalog.connections.length, 1);
      assert.ok(!JSON.stringify(catalog).includes('private'));
      const id = catalog.connections[0].id;
      const saved = await db.query(
        'SELECT provider,sealed_token FROM personal_drive_connection WHERE id=$1',
        [id],
      );
      assert.equal(saved.rows[0].provider, 'google');
      assert.ok(!saved.rows[0].sealed_token.includes('refresh-private'));
      const path = base + '/google/' + id;
      const get = (suffix: string) =>
        owner.request.get(path + suffix, { maxRedirects: 0 });
      assert.equal((await other.request.get(path + '/folder')).status(), 404);
      assert.equal(
        (
          await owner.request.get(base + '/' + id + '/folder?select=1')
        ).status(),
        404,
      );
      assert.equal(
        (await owner.request.get(callback, { maxRedirects: 0 })).headers()
          .location,
        origin + '/?personalDrive=failed&driveProvider=google',
      );
      assert.equal(exchanges, 1);
      await page.getByRole('button', { name: /^Google Drive .*설정$/ }).click();
      await btn('폴더 선택').click();
      await btn('업무 프로젝트').waitFor();
      await shot('picker');
      assert.equal(refreshed, 1);
      assert.equal((await get('/open?item=secret')).status(), 409);
      assert.equal(
        (
          await owner.request.post(path + '/root', {
            headers,
            data: { folder: 'my' },
          })
        ).status(),
        403,
      );
      assert.equal(
        (
          await owner.request.post(path + '/root', {
            headers,
            data: { folder: 'secret' },
          })
        ).status(),
        403,
      );
      await btn('업무 프로젝트').click();
      await btn('이 폴더 연결').click();
      await btn('요구사항.xlsx').waitFor();
      assert.ok(await btn('외부 바로가기').isDisabled());
      await nav
        .getByText('Google Drive · 업무 프로젝트', { exact: true })
        .waitFor();
      await page.locator('.shared-drive-header .drive-read-badge').waitFor();
      assert.equal(
        await page.locator('.shared-drive-header .td-create').count(),
        0,
      );
      await btn('검색 필터').click();
      const format = page.getByRole('combobox', { name: '파일 형식' });
      await format.selectOption('XLSX');
      assert.equal(await btn('설계').count(), 0);
      await format.selectOption('');
      await btn('검색 필터').click();
      assert.equal(await page.locator('.drive-labels').count(),0);
      await btn('추가 작업').click();
      await btn('라벨 관리').click();
      await btn('새 라벨').click();
      await page.getByLabel('라벨 이름').fill('경기도교육청');
      await page.getByLabel('별칭').fill('GOE, 역량진단');
      await btn('파랑').click();
      await btn('라벨 만들기').click();
      await btn('경기도교육청 라벨 지정').click();
      await btn('경기도교육청 라벨 해제').waitFor();
      await shot('label-editor');
      await btn('라벨 관리 닫기').click();
      const newFolder=(parent:string,name:string)=>owner.request.post(path+'/folders?root=project',{headers,data:{parent,name}});
      assert.equal((await newFolder('docs','신규')).status(),403);
      const labelUrl=origin+'/api/labels?provider=google&drive='+id+'&root=project&item=';
      const labelsFor=async (item:string)=>(await owner.request.get(labelUrl+item)).json();
      assert.equal((await labelsFor('child')).labels[0].inherited,true);
      assert.equal((await owner.request.get(labelUrl+'secret')).status(),404);
      await page.getByRole('checkbox',{name:'설계 선택',exact:true}).check();
      await page.getByRole('checkbox',{name:'요구사항.xlsx 선택',exact:true}).check();
      await btn('라벨').click();
      await btn('새 라벨').click();
      await page.getByLabel('라벨 이름').fill('산출물');
      await btn('보라').click();
      await btn('라벨 만들기').click();
      await btn('산출물 라벨 일괄 지정').click();
      await shot('bulk-labels');
      await btn('2개 항목에 적용').click();
      await page.getByRole('dialog',{name:'라벨 일괄 지정'}).waitFor({state:'hidden'});
      await btn('선택 해제').click();
      await page.locator('.file-table .drive-label-marks').filter({hasText:'산출물'}).first().waitFor();
      assert.equal(await page.locator('.file-table .drive-label-marks').filter({hasText:'산출물'}).count(),2);
      await shot('labels-list');
      await btn('격자 보기').click();
      await page.locator('.file-grid-card .drive-label-marks').first().waitFor();
      assert.equal(await page.locator('.file-grid-card .kind').getByText('폴더',{exact:true}).count(),0);
      assert.ok(await page.locator('.file-grid-card .drive-label-marks').evaluateAll(nodes=>nodes.every(el=>{
        const card=el.closest('.file-grid-card')!.getBoundingClientRect();
        const label=el.getBoundingClientRect();
        return label.width>100&&label.right<=card.right&&label.top>=el.previousElementSibling!.getBoundingClientRect().bottom-1;
      })));
      await shot('labels-grid');
      await btn('목록 보기').click();
      await btn('설계 작업').click();
      await page.locator('.pd-row-actions').getByRole('button',{name:'라벨 관리'}).click();
      await btn('산출물 라벨 해제').waitFor();
      await btn('라벨 관리 닫기').click();
      await btn('설계 작업').click();
      await page.locator('.pd-row-actions').getByRole('button',{name:'상세정보'}).click();
      await page.locator('.label-details').getByText('산출물').waitFor();
      await page.locator('.label-details').getByRole('button',{name:'산출물 직접 지정 해제'}).waitFor();
      await page.locator('.personal-file-details').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
      await shot('labels-details');
      await btn('산출물 직접 지정 해제').click();
      await page.locator('.label-details').getByText('산출물').waitFor({state:'hidden'});
      await page.locator('.label-details').getByText('경기도교육청').waitFor();
      await btn('파일 정보 닫기').click();
      const fileLabels=await labelsFor('shared');
      assert.equal(fileLabels.labels.find(l=>l.name==='산출물').direct,true);
      assert.equal(fileLabels.labels.find(l=>l.name==='경기도교육청').inherited,true);
      const badBatch=await owner.request.post(origin+'/api/labels/batch?provider=google&drive='+id+'&root=project&item=project',{headers,data:{items:['docs','secret'],labels:[{id:fileLabels.labels[0].id,revision:1}]}});
      assert.equal(badBatch.status(),409);
      assert.equal((await labelsFor('docs')).labels[0].direct,false);
      const before = JSON.stringify(items);
      const bind = (
        connectionId: string,
        folder = 'project',
        directory = 'trunk',
      ) =>
        owner.request.post(path + '/svn?root=project&folder=' + folder, {
          headers,
          data: { connectionId, path: directory },
        });
      assert.equal((await bind(foreignSvn)).status(), 404);
      assert.equal((await bind(ownSvn, 'other')).status(), 404);
      assert.equal((await bind(ownSvn, 'project', '../bad')).status(), 400);
      await btn('SVN 연결').click();
      await page
        .getByRole('combobox', { name: 'SVN 리포지토리' })
        .selectOption(ownSvn);
      const picker = page.locator('dialog.google-svn.link');
      const trunkButton = btn('trunk');
      await trunkButton.waitFor();
      const tree = picker.locator('.svn-folder-tree');
      const height = await tree.evaluate((el) => el.clientHeight);
      assert.equal(
        await trunkButton.evaluate((el) => getComputedStyle(el).borderTopWidth),
        '0px',
      );
      await trunkButton.click();
      assert.equal(await tree.evaluate((el) => el.clientHeight), height);
      assert.match(
        await picker.locator('.svn-selection').innerText(),
        /products\/trunk/,
      );
      await shot('svn-link');
      await btn('연결하고 비교').click();
      await btn('동기화').click();
      const panel = page.getByRole('dialog', { name: 'SVN 동기화' });
      await panel.getByText('설계/검토.txt', { exact: true }).waitFor();
      assert.equal(
        await panel.locator('.document-format-icon').innerText(),
        'TXT',
      );
      assert.equal(await panel.locator('tbody img').count(), 0);
      await shot('svn-review-google');
      await panel.getByRole('button', { name: /동일/ }).click();
      await panel.locator('tbody .drive-folder-icon').waitFor();
      assert.equal(
        await panel.locator('.document-format-icon').innerText(),
        'XLSX',
      );
      await btn('요구사항.xlsx 제외 목록에 추가').waitFor();
      await shot('review-icons');
      await panel.getByRole('button', { name: /확인 필요/ }).click();
      await panel.getByText('바로가기 제외').waitFor();
      await page.setViewportSize({ width: 390, height: 800 });
      await shot('svn-google-mobile');
      assert.ok(
        await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1300, height: 850 });
      for (const view of ['목록 보기', '격자 보기']) {
        if (view === '격자 보기') await btn(view).click();
        const badge = btn('외부 바로가기 SVN 확인 필요 상세');
        assert.equal(await badge.locator('xpath=ancestor::button').count(), 0);
        const pages = page.context().pages().length;
        await badge.click();
        const notice = page.getByRole('dialog', { name: 'SVN 확인 필요' });
        await notice.getByText('바로가기 제외', { exact: true }).waitFor();
        await notice.getByText(/권장 작업 ·/).waitFor();
        assert.equal(page.context().pages().length, pages);
        await shot(view === '격자 보기' ? 'notice-grid' : 'notice-list');
        await page.keyboard.press('Escape');
        await notice.waitFor({ state: 'hidden' });
      }
      await btn('목록 보기').click();
      const toggle = page.getByRole('switch', {
        name: '에이전트 검토',
        exact: true,
      });
      assert.equal(await toggle.isChecked(), false);
      await shot('svn-google-bar');
      let compares = 0;
      page.on('request', (request) => {
        if (request.url().includes('/compare?')) compares++;
      });
      await btn('설계').click();
      await btn('설계서.docx').waitFor();
      await btn('동기화').waitFor();
      assert.equal(await btn('SVN 연결').count(), 0);
      assert.equal(await btn('SVN 연결 해제').count(), 0);
      await page
        .getByText(/현재 폴더와 하위 항목 기준 · 상위 폴더 ‘업무 프로젝트’/)
        .waitFor();
      assert.equal(await toggle.isDisabled(), true);
      await page.route('**/commit/preview?*', (route) => {
        assert.deepEqual(route.request().postDataJSON(), {
          fileIds: ['child'],
        });
        return route.fulfill({
          json: {
            review: randomUUID(),
            author: 'writer',
            revision: 42,
            entries: [
              {
                group: 'a'.repeat(64),
                action: 'add',
                path: '설계/설계서.docx',
              },
            ],
          },
        });
      });
      await shot('direct-list');
      await btn('설계서.docx SVN 커밋').click();
      await btn('선택한 1개 SVN 커밋').waitFor();
      assert.ok(await btn('선택한 1개 SVN 커밋').isEnabled());
      await shot('direct-file');
      await page.keyboard.press('Escape');
      await page.getByRole('checkbox', { name: '설계서.docx 선택' }).check();
      await btn('SVN 커밋 1개').waitFor();
      await shot('direct-selected');
      await btn('SVN 커밋 1개').click();
      await btn('선택한 1개 SVN 커밋').waitFor();
      await page.keyboard.press('Escape');
      await btn('선택 해제').click();
      await page.unroute('**/commit/preview?*');
      await btn('동기화').click();
      await panel.getByText(/현재 폴더 2개/).waitFor();
      await panel.getByRole('button', { name: /받을 변경/ }).click();
      assert.ok(await page.getByLabel('설계/검토.txt 받기').isDisabled());
      await panel.getByRole('button', { name: /동일/ }).click();
      assert.equal(await panel.locator('tbody tr').count(), 0);
      await panel.getByRole('button', { name: /보낼 변경/ }).click();
      await btn('설계/설계서.docx 제외 목록에 추가').click();
      assert.equal(
        await page.locator('#sync-exclusions').inputValue(),
        '/설계/설계서.docx',
      );
      await page.keyboard.press('Escape');
      delayList = true;
      await page.locator('.personal-path .td-drive-trigger').click();
      await page.getByRole('option', { name: /업무 프로젝트/ }).click();
      await page.getByText(/최근 목록 표시 중/).waitFor();
      assert.equal(await page.locator('.personal-split[inert]').count(), 1);
      await btn('요구사항.xlsx').waitFor();
      delayList = false;
      await btn('동기화').waitFor();
      assert.equal(compares, 0);
      const updated = page.waitForResponse((r) =>
        r.url().includes('/compare?'),
      );
      await btn('SVN 다시 비교').click();
      await updated;
      assert.equal(compares, 1);
      const binding = (await (await get('/folder?root=project')).json()).svn;
      assert.ok(binding.id);
      const projected=await labelsFor('child');
      assert.equal(projected.svn.directory,'trunk');
      const projectLabel=projected.labels.find(l=>l.name==='경기도교육청');
      assert.equal(projectLabel.svn,true);
      assert.equal(projectLabel.direct,false);
      assert.deepEqual(projectLabel.aliases,['GOE','역량진단']);
      const teamRoot=(await db.query('SELECT artcl_idntfr id FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1')).rows[0].id;
      const teamContext=await (await owner.request.get(origin+'/api/labels?provider=team&item='+teamRoot)).json();
      assert.equal(teamContext.labels.find(l=>l.name==='경기도교육청').id,projectLabel.id);
      assert.equal(teamContext.labels.find(l=>l.name==='경기도교육청').direct,false);
      const compareUrl = path + '/svn/' + binding.id + '/compare?root=project';
      const compare = async () => owner.request.post(compareUrl, { headers });
      assert.equal(
        (await other.request.post(compareUrl, { headers })).status(),
        404,
      );
      assert.equal((await bind(ownSvn, 'docs')).status(), 409);
      const startCalls = listCalls;
      const [one, two] = await Promise.all([compare(), compare()]);
      const compared = await one.json();
      assert.deepEqual(await two.json(), compared);
      assert.equal(listCalls - startCalls, 2); // before/after inventory, shared by both requests
      assert.deepEqual(compared.rows.map((r: any) => r.status).sort(), [
        'check',
        'receive',
        'same',
        'same',
        'send',
      ]);
      assert.equal(reads, 1);
      const inherited = await (
        await get('/folder?root=project&folder=docs')
      ).json();
      assert.equal(inherited.svn.folderId, 'project');
      const baseline = async () =>
        (
          await db.query(
            'SELECT baseline,checked_at FROM google_svn_binding WHERE id=$1',
            [binding.id],
          )
        ).rows[0];
      const issueToken = async (ctx: typeof owner) => {
        const response = await ctx.request.post(origin + '/api/mcp-tokens', {
          headers,
          data: { name: 'Google SVN review' },
        });
        assert.equal(response.status(), 201);
        return (await response.json()).token;
      };
      const token = await issueToken(owner);
      const call = async (name: string, args: object = {}, bearer = token) => {
        const response = await owner.request.post(origin + '/api/mcp', {
          headers: {
            Authorization: 'Bearer ' + bearer,
            Accept: 'application/json, text/event-stream',
          },
          data: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          },
        });
        assert.equal(response.status(), 200);
        return (await response.json()).result;
      };
      const list = 'list_google_svn_bindings';
      const review = 'review_google_svn_changes';
      const args = { bindingId: binding.id, focus: ['검토.txt'] };
      const accessUrl = compareUrl.replace('/compare?', '/review-access?');
      assert.deepEqual((await call(list)).structuredContent.bindings, []);
      assert.equal((await call(review, args)).isError, true);
      assert.equal(
        (
          await other.request.post(accessUrl, {
            headers,
            data: { enabled: true },
          })
        ).status(),
        404,
      );
      assert.equal((await other.request.get(path + '/svn')).status(), 404);
      await toggle.click();
      await btn('취소').click();
      assert.equal(await toggle.isChecked(), false);
      assert.deepEqual((await call(list)).structuredContent.bindings, []);
      await toggle.click();
      await shot('review-consent');
      await btn('검토 허용').click();
      await page
        .getByRole('switch', { name: '에이전트 검토', checked: true })
        .waitFor();
      await shot('review-on');
      await btn('동기화').waitFor();
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      assert.deepEqual((await call(list)).structuredContent.bindings, [
        {
          bindingId: binding.id,
          folderAtGrant: '업무 프로젝트',
          svnDirectory: 'trunk',
        },
      ]);
      await db.query(
        "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'editor' FROM user_acnt WHERE oidc_subject='other' ON CONFLICT DO NOTHING",
      );
      await other.request.post(origin + '/api/teams/active', {
        headers,
        data: { spaceId: 1 },
      });
      assert.equal((await other.request.get(labelUrl+'child')).status(),404);
      const otherToken = await issueToken(other);
      const workbook=make('workbook','WBS.xlsx','project','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      workbook.size=String(workbookBytes.length);
      workbook.sha256Checksum=createHash('sha256').update(workbookBytes).digest('hex');
      items.push(workbook);
      const historyUrl=accessUrl.replace('/review-access','/history-access');
      const grantHistory=(enabled:boolean)=>owner.request.post(historyUrl,{headers,data:{enabled}});
      const historyFlag=async()=>(await db.query('SELECT mcp_history FROM google_svn_binding WHERE id=$1',[binding.id])).rows[0].mcp_history;
      assert.equal(await historyFlag(),false);
      assert.equal((await other.request.post(historyUrl,{headers,data:{enabled:true}})).status(),404);
      assert.equal((await grantHistory(true)).status(),200);
      assert.equal(await historyFlag(),true);
      assert.equal((await owner.request.post(accessUrl,{headers,data:{enabled:false}})).status(),200);
      assert.equal(await historyFlag(),false);
      assert.equal((await grantHistory(true)).status(),404);
      assert.equal((await owner.request.post(accessUrl,{headers,data:{enabled:true}})).status(),200);
      assert.equal(await historyFlag(),false);
      const wbsUrl=accessUrl.replace('/review-access','/wbs-access');
      const permissionWbs=(fileId:string|null)=>owner.request.post(wbsUrl,{headers,data:{fileId}});
      const taskArgs={label:'GOE',wbs:{asOf:'2026-12-26',terms:['SSO']}};
      const inspectWbs=async()=>JSON.stringify(await call('search_label_evidence',taskArgs));
      assert.doesNotMatch(await inspectWbs(),/담당A/);
      assert.equal((await other.request.post(wbsUrl,{headers,data:{fileId:'workbook'}})).status(),404);
      assert.ok((await permissionWbs('secret')).status()>=400);
      assert.equal((await permissionWbs('workbook')).status(),200);
      const weekly=await call('search_label_evidence',{label:'GOE',weekly:{start:'2026-12-21',end:'2026-12-26'}});
      assert.ok(weekly.structuredContent.weekly.tasks.some((t:any)=>t.owner==='담당A'));
      assert.equal(weekly.structuredContent.sources.find((s:any)=>s.source==='svn').status,'not_linked');
      const wbsReport=await inspectWbs();
      assert.match(wbsReport,/담당A/);
      assert.match(wbsReport,/past_due_incomplete/);
      assert.match(wbsReport,/일정!D2/);
      assert.doesNotMatch(wbsReport,/hidden-secret/);
      assert.doesNotMatch(JSON.stringify(await call('search_label_evidence',taskArgs,otherToken)),/담당A/);
      workbook.parents=['other'];
      assert.doesNotMatch(await inspectWbs(),/담당A/);
      workbook.parents=['project'];
      assert.equal((await permissionWbs(null)).status(),200);
      assert.doesNotMatch(await inspectWbs(),/담당A/);
      items.pop();
      const proposalArgs = {
        bindingId: binding.id,
        fileIds: ['child'],
        message: '설계서 추가',
      };
      const prepare = 'prepare_google_svn_commit',
        approve = 'approve_google_svn_commit',
        status = 'get_google_svn_commit_status';
      assert.equal(
        (await call(prepare, proposalArgs, otherToken)).isError,
        true,
      );
      assert.equal((await call(prepare, proposalArgs)).isError, true);
      env.CIBO_GOOGLE_SVN_COMMIT_TARGET = createHash('sha256')
        .update(
          JSON.stringify([
            binding.id,
            'https://example.test/svn/products',
            'trunk',
            'fixture-repo',
          ]),
        )
        .digest('hex');
      const commitAccessUrl = path+'/svn/'+binding.id+'/commit-access?root=project';
      const permission=async()=> (await owner.request.get(commitAccessUrl)).json();
      const updateAccess=(enabled:boolean,version:string)=>owner.request.post(commitAccessUrl,{headers,data:{enabled,version}});
      assert.equal((await permission()).enabled,true);
      assert.equal((await other.request.get(commitAccessUrl)).status(),404);
      assert.equal((await other.request.post(commitAccessUrl,{headers,data:{enabled:false,version:(await permission()).version}})).status(),404);
      const prepared = (await call(prepare, proposalArgs)).structuredContent;
      assert.equal(prepared.state, 'prepared', JSON.stringify(prepared));
      const ref = { requestId: prepared.requestId };
      const endpoint =
        origin + '/api/personal-drives/google-commit-requests/' + ref.requestId;
      assert.equal(
        (
          await owner.request.post(endpoint, {
            headers,
            data: { action: 'approve' },
          })
        ).status(),
        409,
      );
      assert.equal((await call(approve, ref, otherToken)).isError, true);
      const link = (await call(approve, ref)).structuredContent;
      assert.equal(link.state, 'awaiting_approval');
      assert.equal((await other.request.get(endpoint)).status(), 404);
      assert.equal(
        (
          await other.request.post(endpoint, {
            headers,
            data: { action: 'approve' },
          })
        ).status(),
        404,
      );
      const approvalPage = await owner.newPage();
      approvalPage.setDefaultTimeout(6000);
      await approvalPage.goto(link.approvalUrl);
      await approvalPage
        .getByRole('button', { name: '1개 승인하고 커밋' })
        .waitFor();
      assert.equal(
        (await call(status, ref)).structuredContent.state,
        'awaiting_approval',
      );
      if (process.env.GDRIVE_SCREENSHOTS)
        await approvalPage.screenshot({
          path: process.env.GDRIVE_SCREENSHOTS + '/commit-request.png',
        });
      await approvalPage.getByRole('button', { name: '거절' }).click();
      await approvalPage.getByText('승인 요청을 거절했습니다.').waitFor();
      await approvalPage.close();
      assert.equal(
        (await call(status, ref)).structuredContent.state,
        'rejected',
      );
      assert.equal(
        (
          await owner.request.post(endpoint, {
            headers,
            data: { action: 'approve' },
          })
        ).status(),
        409,
      );
      assert.equal((await call(status, ref, otherToken)).isError, true);
      delete env.CIBO_GOOGLE_SVN_COMMIT_TARGET;

      assert.deepEqual(
        (await call(list, {}, otherToken)).structuredContent.bindings,
        [],
      );
      assert.equal((await call(review, args, otherToken)).isError, true);
      svnItems.push({
        path: '이전/원본.docx',
        folder: false,
        size: 5260,
        etag: 'original',
      });
      const beforePairReads = reads;
      const paired = (
        await call(review, { bindingId: binding.id, focus: ['원본.docx'] })
      ).structuredContent;
      assert.equal(paired.related, 2);
      assert.ok(
        paired.items.every(
          (item: any) => item.recommendation.action === 'svnPath',
        ),
      );
      assert.equal(reads, beforePairReads + 1);
      assert.deepEqual(paired.items.map((x: any) => x.pairedPath).sort(), [
        '설계/설계서.docx',
        '이전/원본.docx',
      ]);
      await btn('SVN 다시 비교').click();
      await btn('동기화').click();
      await panel.getByRole('button', { name: /확인 필요/ }).click();
      await panel
        .getByText('SVN · 이전/원본.docx', { exact: true })
        .first()
        .waitFor();
      assert.equal(
        await panel.getByText('동일 내용 · 이동 및 이름 변경 후보').count(),
        1,
      );
      await panel.getByText('Drive 위치와 파일명을 SVN과 맞추기').waitFor();
      assert.equal(await btn('권장안 선택').count(), 0);
      await shot('paired-review');
      const filterPath = panel.getByRole('searchbox', {
        name: '비교 경로 검색',
      });
      for (const term of ['원본.docx', '설계서.docx']) {
        await filterPath.fill(term);
        assert.equal(await panel.locator('tbody tr').count(), 1);
      }
      await panel
        .locator('footer')
        .getByRole('button', { name: '닫기' })
        .click();
      await panel.waitFor({ state: 'hidden' });
      assert.equal(
        reads,
        beforePairReads + 1,
        'web shares verified hashes from the read-only review',
      );
      svnItems.at(-1)!.etag = 'updated';
      const changedPair = await call(review, { bindingId: binding.id });
      assert.equal(changedPair.isError, undefined);
      assert.equal(reads, beforePairReads + 2, 'only changed SVN file is read');
      await call(review, { bindingId: binding.id });
      assert.equal(reads, beforePairReads + 2);
      svnItems.pop();
      const beforeReview = await baseline();
      const report = await call(review, args);
      assert.equal(report.isError, undefined, JSON.stringify(report.content));
      const first = report.structuredContent;
      assert.deepEqual(first.counts, {
        check: 1,
        receive: 1,
        same: 2,
        send: 1,
      });
      assert.equal(first.related, 1);
      assert.deepEqual(
        first.items.map((i: any) => i.path),
        ['설계/검토.txt'],
      );
      assert.doesNotMatch(
        JSON.stringify(report),
        /fixture-password|example.test|driveId|요구사항.xlsx/,
      );
      const unmatched = (await call(review, { ...args, focus: ['none.txt'] }))
        .structuredContent;
      assert.deepEqual(unmatched.items, []);
      assert.equal(unmatched.totalChanges, 3);
      const more = {
        ...args,
        offset: first.nextOffset,
        snapshot: first.snapshot,
      };
      assert.equal(
        (await call(review, more)).structuredContent.items.length,
        2,
      );
      assert.equal(
        (await call(review, { ...more, snapshot: 'a'.repeat(64) })).isError,
        true,
      );
      partial = true;
      assert.equal((await call(review, args)).isError, true);
      partial = false;
      assert.deepEqual(await baseline(), beforeReview);
      const applyUrl = compareUrl.replace('/compare?', '/apply?');
      const ignoreUrl = compareUrl.replace('/compare?', '/ignore?');
      const receive = { action: 'receive', path: '설계/검토.txt' };
      const applyData = { snapshot: compared.snapshot, choices: [receive] };
      assert.equal(
        (
          await owner.request.post(applyUrl, { headers, data: applyData })
        ).status(),
        403,
      );
      assert.equal(
        (
          await other.request.post(applyUrl, { headers, data: applyData })
        ).status(),
        404,
      );
      assert.equal(
        (
          await other.request.post(ignoreUrl, {
            headers,
            data: { generation: null, rules: ['설계/'] },
          })
        ).status(),
        404,
      );
      await btn('SVN 다시 비교').click();
      await btn('동기화').click();
      await panel.getByRole('button', { name: /보낼 변경/ }).click();
      await page.getByLabel('설계/설계서.docx 처리 방법').selectOption('stage');
      await btn('선택 검토 1').click();
      await shot('selection-confirm');
      await btn('선택 작업 실행').click();
      await page.getByText(/완료 1개/).waitFor();
      await page
        .getByRole('dialog')
        .locator('footer')
        .getByRole('button', { name: '닫기' })
        .click();
      await btn('동기화').click();
      await btn('커밋 후보 1').click();
      await btn('후보에서 제외').waitFor();
      await btn('SVN 커밋 검토').click();
      await page.getByText(/이 연결의 SVN 커밋이 활성화되지/).waitFor();
      await page.route('**/commit/preview?*', (route) =>
        route.fulfill({
          json: {
            review: randomUUID(),
            author: 'writer',
            revision: 42,
            entries: [
              {
                group: 'a'.repeat(64),
                action: 'add',
                path: '설계/설계서.docx',
              },
              { group: 'b'.repeat(64), action: 'delete', path: '이전.txt' },
              {
                group: 'c'.repeat(64),
                action: 'modify',
                path: '충돌.txt',
                reason: 'SVN 변경 충돌',
              },
            ],
          },
        }),
      );
      await page.keyboard.press('Escape');
      await btn('SVN 커밋').click();
      const commitRows = page.locator('.commit-list');
      await btn('신규 추가만 선택').click();
      assert.equal(
        await commitRows.getByRole('checkbox').first().isChecked(),
        true,
      );
      assert.equal(
        await commitRows.getByRole('checkbox').nth(1).isChecked(),
        false,
      );
      assert.ok(await btn('선택한 1개 SVN 커밋').isEnabled());
      assert.ok(await commitRows.getByRole('checkbox').last().isDisabled());
      await commitRows.getByRole('checkbox').nth(1).check();
      assert.ok(await btn('선택한 2개 SVN 커밋').isDisabled());
      await shot('svn-selective-commit');
      await page.unroute('**/commit/preview?*');
      await commitRows
        .getByRole('button', { name: '동기화 제외' })
        .first()
        .click();
      assert.equal(
        await page.locator('#sync-exclusions').inputValue(),
        '/설계/설계서.docx',
      );
      await page.locator('#sync-exclusions').fill('설계/\n*.tmp');
      await shot('selection-ignore');
      await btn('저장 후 다시 비교').click();
      await btn('동기화').click();
      await btn('제외 목록 2').waitFor();
      assert.equal(
        await page.getByRole('button', { name: /신규 항목 모두 선택/ }).count(),
        0,
      );
      assert.equal(await btn('커밋 후보 1').count(), 0);
      const ignored = (await call(review, { bindingId: binding.id }))
        .structuredContent;
      assert.equal(ignored.hasExclusions, true);
      assert.equal(ignored.totalChanges, 1);
      assert.doesNotMatch(JSON.stringify(ignored), /설계/);
      assert.equal(
        (
          await owner.request.post(applyUrl, { headers, data: applyData })
        ).status(),
        409,
      );
      await btn('제외 목록 2').click();
      await page.locator('#sync-exclusions').fill('');
      // The previous view can still be idle while the saved folder is reloading.
      // Do not race the MCP read against the browser updating the SVN baseline.
      const refreshedComparison = page.waitForResponse(r =>
        r.url() === compareUrl && r.request().method() === 'POST');
      await btn('저장 후 다시 비교').click();
      const refreshedResponse = await refreshedComparison;
      assert.equal(refreshedResponse.status(), 200);
      await refreshedResponse.finished();
      await btn('동기화').waitFor();
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      const afterReset = await call(review, args);
      assert.notEqual(afterReset.isError, true, JSON.stringify(afterReset.content));
      assert.equal(afterReset.structuredContent.totalChanges, 3);
      await btn('연결 정보').click();
      await page
        .getByRole('complementary', { name: '연결 정보' })
        .getByText('폴더 연결 관리', { exact: true })
        .click();
      await btn('연결 관리로 돌아가기').click();
      const pluginToggle = page.getByRole('switch', {
        name: '업무 프로젝트 · 에이전트 검토',
      });
      await pluginToggle.waitFor();
      assert.equal(await pluginToggle.isChecked(), true);
      await shot('review-plugin');
      const theme = async (value: string) =>
        page
          .locator('.drive-shell')
          .evaluate((el, v) => el.setAttribute('data-appearance', v), value);
      await theme('day');
      await shot('review-plugin-day');
      await page.setViewportSize({ width: 390, height: 810 });
      await shot('review-plugin-mobile');
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      await pluginToggle.click();
      await page
        .getByRole('switch', {
          name: '업무 프로젝트 · 에이전트 검토',
          checked: false,
        })
        .waitFor();
      assert.deepEqual((await call(list)).structuredContent.bindings, []);
      await pluginToggle.click();
      await btn('검토 허용').click();
      await page
        .getByRole('switch', {
          name: '업무 프로젝트 · 에이전트 검토',
          checked: true,
        })
        .waitFor();
      await btn('드라이브 열기').click();
      await toggle.waitFor();
      assert.equal(await toggle.isChecked(), true);
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      await shot('review-folder-mobile');
      await theme('night');
      await page.setViewportSize({ width: 1300, height: 850 });
      await toggle.click();
      await page
        .getByRole('switch', { name: '에이전트 검토', checked: false })
        .waitFor();
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      assert.deepEqual((await call(list)).structuredContent.bindings, []);
      assert.equal((await call(review, args)).isError, true);
      const prior = await baseline();
      svnItems[1].etag = 'v2';
      drift = true;
      assert.equal((await compare()).status(), 409);
      assert.deepEqual(await baseline(), prior);
      drift = false;
      const afterDrift = reads;
      svnItems[1].etag = 'v2';
      assert.equal((await compare()).status(), 200);
      assert.equal(
        reads,
        afterDrift + 1,
        'drifting comparison must not prime the cache',
      );
      svnItems[1].etag = 'v1';
      assert.equal(
        (
          await owner.request.post(
            compareUrl.replace('root=project', 'root=other'),
            { headers },
          )
        ).status(),
        404,
      );
      assert.equal(JSON.stringify(items), before);
      assert.equal(
        (await db.query('SELECT count(*) FROM svn_folder_policy')).rows[0]
          .count,
        '0',
      );
      assert.equal(
        (await db.query('SELECT count(*) FROM svn_commit_review')).rows[0]
          .count,
        '0',
      );
      partial = true;
      assert.equal((await compare()).status(), 502);
      partial = false;
      assert.equal(
        (
          await other.request.delete(
            path + '/svn/' + binding.id + '?root=project',
            { headers },
          )
        ).status(),
        404,
      );
      const upgrade = async () => {
        const auth = new URL(
          (
            await (
              await owner.request.post(base + '/start', {
                headers,
                data: { provider: 'google', upgradeDrive: id },
              })
            ).json()
          ).url,
        );
        assert.equal(
          auth.searchParams.get('scope'),
          'https://www.googleapis.com/auth/drive',
        );
        return (
          await owner.request.get(
            auth.searchParams.get('redirect_uri') +
              '?code=upgrade&state=' +
              auth.searchParams.get('state'),
            { maxRedirects: 0 },
          )
        ).headers().location;
      };
      assert.match(await upgrade(), /personalDrive=failed/);
      assert.equal((await (await compare()).json()).writable, false);
      upgradedAccount = 'original';
      assert.match(await upgrade(), /personalDrive=connected/);
      const writable = await (await compare()).json();
      assert.equal(writable.writable, true);
      assert.deepEqual(
        await (
          await owner.request.post(base + '/start', {
            headers,
            data: { provider: 'google', upgradeDrive: id },
          })
        ).json(),
        { alreadyWritable: true },
      );
      assert.equal(
        (await (await get('/folder?root=project')).json()).syncWritable,
        true,
      );
      assert.equal(
        (await (await get('/folder?root=project')).json()).svn.id,
        binding.id,
      );
      // A failed legacy access token is not needed for renewal; the recorded provider identity and existing roots must match.
      const beforeRenew=(await db.query('SELECT root_id,additional_roots,credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0];
      await db.query('UPDATE personal_drive_connection SET reauth_required=true WHERE id=$1',[id]);
      const warning=await (await owner.request.get(base+'/auth-notices')).json();
      assert.ok(warning.some((n:any)=>n.id===id&&n.auth.state==='reauth_required'));
      const renew=async()=>{
        const response=await owner.request.post(base+'/start',{headers,data:{provider:'google',renewDrive:id}});
        assert.equal(response.status(),200);const auth=new URL((await response.json()).url);
        assert.equal(auth.searchParams.get('scope'),'https://www.googleapis.com/auth/drive');
        return (await owner.request.get(auth.searchParams.get('redirect_uri')+'?code=renew&state='+auth.searchParams.get('state'),{maxRedirects:0})).headers().location;
      };
      upgradedAccount='different';assert.match(await renew(),/personalDrive=failed/);
      assert.equal((await db.query('SELECT credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0].credential_revision,beforeRenew.credential_revision);
      upgradedAccount='original';assert.match(await renew(),/personalDrive=renewed/);
      const afterRenew=(await db.query('SELECT root_id,additional_roots,credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0];
      assert.deepEqual(afterRenew,{...beforeRenew,credential_revision:beforeRenew.credential_revision+1});
      assert.equal((await (await get('/folder?root=project')).json()).svn.id,binding.id);
      assert.ok((await (await owner.request.get(base+'/auth-notices')).json()).some((n:any)=>n.id===id&&n.auth.state==='expiring'));
      await db.query('UPDATE personal_drive_connection SET credential_expires_at=NULL WHERE id=$1',[id]);
      const {rows:[legacy]}=await db.query('SELECT account_id,root_id,additional_roots FROM personal_drive_connection WHERE id=$1',[id]);
      const legacyToken=sealSecret(env,JSON.stringify(['personal-drive','google',legacy.account_id,id]),JSON.stringify({access:'expired-private',refresh:'denied-refresh',expiresAt:Date.now()-3600000,scope:'https://www.googleapis.com/auth/drive'}));
      await db.query('UPDATE personal_drive_connection SET provider_identity_hash=NULL,sealed_token=$2 WHERE id=$1',[id,legacyToken]);
      const unconfirmed=await (await owner.request.post(base+'/start',{headers,data:{provider:'google',renewDrive:id}})).json();
      assert.deepEqual(unconfirmed,{requiresConfirmation:true});
      const legacyAuth=new URL((await (await owner.request.post(base+'/start',{headers,data:{provider:'google',renewDrive:id,confirmLinkedFolders:true}})).json()).url);
      const completed=await owner.request.get(legacyAuth.searchParams.get('redirect_uri')+'?code=renew&state='+legacyAuth.searchParams.get('state'),{maxRedirects:0});
      assert.match(completed.headers().location,/personalDrive=renewed/);
      assert.deepEqual((await db.query('SELECT root_id,additional_roots FROM personal_drive_connection WHERE id=$1',[id])).rows[0],{root_id:legacy.root_id,additional_roots:legacy.additional_roots});
      await db.query('UPDATE personal_drive_connection SET credential_expires_at=NULL WHERE id=$1',[id]);

      await btn('SVN 다시 비교').click();
      await btn('동기화').click();
      assert.equal(await btn('쓰기 권한 연결').count(), 0);
      await panel
        .locator('footer')
        .getByRole('button', { name: '닫기' })
        .click();
      svnItems.push({
        path: '이전/원본.docx',
        folder: false,
        size: 5260,
        etag: 'pair',
      });
      await btn('SVN 다시 비교').click();
      await btn('동기화').click();
      await panel.getByRole('button', { name: /확인 필요/ }).click();
      await btn('권장안 선택').waitFor();
      await btn('SVN 경로 기준 1').click();
      assert.equal(await panel.locator('tbody tr').count(), 1);
      await btn('전체 작업 2').click();
      await shot('sync-advice');
      await page.setViewportSize({ width: 390, height: 810 });
      await page
        .locator('.drive-shell')
        .evaluate((el) => el.setAttribute('data-appearance', 'day'));
      await shot('sync-advice-mobile');
      assert.ok(
        await panel
          .locator('.svn-scroll')
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.setViewportSize({ width: 1300, height: 850 });
      await btn('권장안 선택').click();
      assert.equal(
        await page.getByLabel('설계/설계서.docx 처리 방법').inputValue(),
        'svnPath',
      );
      assert.equal(items[6].name, '설계서.docx');
      await panel
        .locator('footer')
        .getByRole('button', { name: '닫기' })
        .click();
      svnItems.pop();
      svnItems.push(
        { path: '설계/보류.txt', folder: false, size: 26, etag: 'held' },
        { path: '설계2/범위밖.txt', folder: false, size: 32, etag: 'outside' },
      );
      svnItems.push({
        path: '설계/설계서.docx',
        folder: false,
        size: 24,
        etag: 'different',
      });
      await btn('설계').click();
      await btn('설계서.docx').waitFor();
      await btn('SVN 다시 비교').click();
      await btn('설계서.docx SVN 업데이트').click();
      const singleUpdate=page.getByRole('dialog',{name:'SVN 업데이트',exact:true});
      await singleUpdate.getByText('SVN · 설계/설계서.docx').waitFor();
      await singleUpdate.getByRole('alert').waitFor();
      await singleUpdate.getByRole('button',{name:'취소'}).click();
      await page.getByRole('checkbox',{name:'설계서.docx 선택'}).check();
      await btn('SVN 업데이트').click();
      const onlyOne=page.waitForRequest(r=>r.url().includes('/apply?')&&r.method()==='POST');
      await page.route('**/svn/*/apply?*',route=>route.fulfill({json:{results:[{path:'설계/설계서.docx',action:'replace',ok:true}]}}));
      await singleUpdate.getByRole('button',{name:'이 파일만 덮어쓰기'}).click();
      const overwrite=(await onlyOne).postDataJSON();
      assert.deepEqual(overwrite.choices,[{path:'설계/설계서.docx',action:'replace'}]);
      assert.ok(overwrite.snapshot);
      await page.getByRole('dialog',{name:'작업 결과'}).getByText(/완료 1개/).waitFor();
      await page.keyboard.press('Escape');
      await page.unroute('**/svn/*/apply?*');
      await btn('선택 해제').click();
      await btn('동기화').click();
      await panel.getByRole('button', { name: /확인 필요/ }).click();
      await btn('권장안 적용 · 새 파일로 받기').waitFor();
      assert.equal(await panel.locator('tbody tr').count(), 1);
      await shot('subfolder-copy');
      await btn('권장안 적용 · 새 파일로 받기').click();
      await page
        .getByText('기존 파일을 보존하고 새 파일로 SVN 연결을 전환합니다.')
        .waitFor();
      await btn('이전').click();
      await btn('선택 해제').click();
      await panel.getByRole('button', { name: /받을 변경/ }).click();
      assert.equal(await panel.locator('tbody tr').count(), 2);
      assert.equal(await panel.getByText('설계2/범위밖.txt').count(), 0);
      await page.getByLabel('표시된 신규 항목 모두 받기').check();
      await page.getByLabel('설계/보류.txt 받기').uncheck();
      assert.ok(await page.getByLabel('설계/검토.txt 받기').isChecked());
      const controls = await panel.locator('table input[type=checkbox]').evaluateAll(inputs =>
        inputs.map(el => {
          const style = getComputedStyle(el);
          return [style.width, style.height, style.borderRadius, el.matches(':indeterminate')];
        }),
      );
      assert.equal(controls.length, 3);
      assert.ok(controls.every(([w,h,r]) => w === '18px' && h === '18px' && r === '50%'));
      assert.equal(controls[0][3], true);
      await shot('subfolder-receive');
      await btn('선택한 항목 받기 1').click();
      assert.equal(
        await page.getByText('설계/보류.txt', { exact: true }).count(),
        0,
      );
      await page.getByText(/가져오기 1개 · 커밋 후보 등록 0개/).waitFor();
      await page.keyboard.press('Escape');
      svnItems.pop();
      await page.locator('.personal-path .td-drive-trigger').click();
      await page.getByRole('option', { name: /업무 프로젝트/ }).click();
      await btn('요구사항.xlsx').waitFor();
      await btn('SVN 다시 비교').click();
      await btn('동기화').click();
      await btn('신규 항목 모두 받기 3').click();
      await page.getByText(/가져오기 3개 · 커밋 후보 등록 0개/).waitFor();
      await shot('bulk-confirm');
      assert.equal(
        items.some((i) => i.id === 'received'),
        false,
      );
      await btn('이전').click();
      await btn('선택 해제').click();
      await panel.getByRole('button', { name: /보낼 변경/ }).click();
      await page.getByLabel('설계/설계서.docx 처리 방법').selectOption('stage');
      await panel.getByRole('button', { name: /받을 변경/ }).click();
      await page.getByLabel('설계/검토.txt 받기').check();
      await shot('selection-import');
      await btn('선택 검토 2').click();
      let interruptedPoll = 0;
      await page.route(
        (url) => url.pathname.endsWith('/task'),
        async (route) => {
          interruptedPoll++;
          await route.abort();
        },
        { times: 1 },
      );
      const acceptedJob = page.waitForResponse((r) =>
        r.url().includes('/apply?'),
      );
      await btn('선택 작업 실행').click();
      const response = await acceptedJob;
      assert.equal(response.status(), 202);
      assert.deepEqual(
        response
          .request()
          .postDataJSON()
          .choices.filter((c: any) => c.action === 'receive'),
        [{ path: '설계/검토.txt', action: 'receive' }],
      );
      const currentTask = (await response.json()).task;
      assert.equal(currentTask.status, 'running');
      const taskUrl = applyUrl.replace('/apply?', '/task?');
      try {
        await btn('백그라운드에서 계속').click();
        await btn('진행 상황').waitFor();
        await page.locator('.svn-bar progress[value="1"][max="2"]').waitFor();
        await shot('google-sync-progress');
        assert.equal((await other.request.get(taskUrl)).status(), 404);
        const executing = (await (await owner.request.get(taskUrl)).json())
          .task;
        assert.equal(interruptedPoll, 1);
        assert.equal(executing.id, currentTask.id);
        const replayResponse = await owner.request.post(applyUrl, {
          headers: { ...headers, 'X-Cibo-Sync-Task': currentTask.id },
          data: JSON.parse(response.request().postData()!),
        });
        assert.equal(replayResponse.status(), 202);
        assert.equal((await replayResponse.json()).task.id, currentTask.id);
        assert.equal(executing.results.length, 1);
        assert.equal(executing.results[0].ok, true);
        const duplicate = await owner.request.post(applyUrl, {
          headers: { ...headers, 'X-Cibo-Sync-Task': randomUUID() },
          data: JSON.parse(response.request().postData()!),
        });
        assert.equal(duplicate.status(), 409);
        await btn('진행 상황').click();
        await page.getByRole('dialog', { name: '동기화 진행 상황' }).waitFor();
        await shot('google-sync-detail');
        await page.keyboard.press('Escape');
        await btn('설계').click();
        await btn('설계서.docx').waitFor();
        await page.locator('.svn-bar progress[value="1"]').waitFor();
        await page.setViewportSize({ width: 390, height: 810 });
        await shot('google-sync-progress-mobile');
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        );
      } finally {
        allowUpload();
      }
      await btn('검토.txt').waitFor();
      await page.getByText(/동기화 완료 · 2 \/ 2개 성공/).waitFor();
      assert.equal(uploadCount, 1);
      await page.setViewportSize({ width: 1300, height: 850 });
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      assert.equal((await newFolder('other','신규')).status(),404);
      assert.equal((await newFolder('docs','설계서.docx')).status(),409);
      items[4].capabilities.canAddChildren=false;
      assert.equal((await newFolder('docs','신규')).status(),403);
      items[4].capabilities.canAddChildren=true;
      assert.equal((await newFolder('docs','신규')).status(),201);
      assert.equal((await owner.request.post(path+'/upload?root=project&folder=docs&name='+encodeURIComponent('직접.txt'),{
        headers:{...headers,'Content-Type':'application/octet-stream'},data:Buffer.from('direct-upload')
      })).status(),201);
      await page.getByText('만들기 또는 업로드',{exact:true}).first().waitFor();
      await checkUploadBatch(page, '파일 업로드', 'personal-drives/google/' + id + '/upload');
      const fileUrl=path+'/file?root=project&item=child';
      const match={...headers,'If-Match':'"1"'};
      assert.equal((await owner.request.delete(fileUrl,{headers:{...headers,'If-Match':'"0"'}})).status(),409);
      assert.equal((await owner.request.delete(fileUrl.replace('child','shared'),{headers:match})).status(),403);
      assert.equal((await owner.request.post(path+'/file-change?root=project&item=child',{headers:match,data:{name:'수정.docx'}})).status(),200);
      assert.equal((await owner.request.delete(fileUrl,{headers:match})).status(),200);
      await shot('google-sync-complete');
      await btn('결과 보기').click();
      await page.getByText(/완료 2개/).waitFor();
      await page
        .getByRole('dialog')
        .locator('footer')
        .getByRole('button', { name: '닫기' })
        .click();
      await btn('동기화 알림 닫기').click();
      await page.locator('.personal-path .td-drive-trigger').click();
      await page.getByRole('option', { name: /업무 프로젝트/ }).click();
      await btn('요구사항.xlsx').waitFor();
      await btn('동기화').waitFor();
      await page.waitForFunction(() => !document.querySelector('.svn-loading'));
      assert.equal(await btn('결과 보기').count(), 0);
      assert.equal(
        await page.locator('.shared-drive-header .drive-read-badge').count(),
        0,
      );
      assert.equal(
        await page.locator('.shared-drive-header .td-create').count(),
        1,
      );
      svnItems.splice(-2);
      const createMenu=page.locator('.shared-drive-header .td-create summary');
      await createMenu.click();
      await btn('새 폴더').waitFor();
      await btn('파일 올리기').waitFor();
      await shot('create-menu');
      await createMenu.click();
      await shot('sync-enabled');
      const after = await (await compare()).json();
      assert.equal(
        after.rows.find((r: any) => r.path === receive.path).status,
        'same',
      );
      assert.equal(
        (
          await owner.request.post(applyUrl, {
            headers,
            data: { snapshot: writable.snapshot, choices: [receive] },
          })
        ).status(),
        409,
      );
      items.pop();
      const initialAccess=await permission();
      assert.equal(initialAccess.enabled,false);
      await btn('SVN 연결 설정').click();
      await btn('SVN 커밋 권한').click();
      const projectSwitch=page.getByRole('switch',{name:'이 프로젝트의 SVN 커밋 허용'});
      await projectSwitch.waitFor();
      assert.equal(await projectSwitch.isChecked(),false);
      await projectSwitch.click();
      await shot('commit-permission');
      await btn('권한 저장').click();
      await projectSwitch.waitFor({state:'hidden'});
      const allowed=await permission();
      assert.equal(allowed.enabled,true);
      assert.equal((await updateAccess(false,initialAccess.version)).status(),409);
      assert.equal((await updateAccess(false,allowed.version)).status(),200);
      assert.equal((await permission()).enabled,false);
      await btn('SVN 연결 설정').click();
      await btn('SVN 연결 해제').click();
      await btn('연결 해제').click();
      await btn('SVN 연결').waitFor();
      assert.equal((await compare()).status(), 404);
      assert.equal(JSON.stringify(items), before);
      const childLink = await bind(ownSvn, 'docs');
      assert.equal(childLink.status(), 201);
      const childId = (await childLink.json()).id;
      const permissionList = await (await get('/svn')).json();
      assert.equal(permissionList.bindings.length, 1);
      assert.equal(permissionList.bindings[0].folderName, '설계');
      assert.equal(permissionList.bindings[0].reviewEnabled, false);
      assert.doesNotMatch(
        JSON.stringify(permissionList),
        /sealed|fixture-password|refresh-private/,
      );
      // Move the bound folder after linking: the persisted ancestor array is stale.
      items.push(
        make('middle', '프로젝트', 'project'),
        make('sibling', '별도 업무', 'project'),
      );
      items[4].parents = ['middle'];
      const retainedState = {
        ignore: ['*.tmp'],
        generation: randomUUID(),
        staged: [{ path: 'file', id: 'child' }],
        backups: [{ id: 'backup', path: 'file' }],
        aliases: [],
      };
      await db.query(
        `UPDATE google_svn_binding SET mcp_review_label='설계',checked_at=now(),baseline=$2,sync_state=$3 WHERE id=$1`,
        [
          childId,
          JSON.stringify([
            {
              path: 'file',
              id: 'child',
              folder: false,
              hash: 'test',
              etag: 'r1',
            },
          ]),
          JSON.stringify(retainedState),
        ],
      );
      const savedBinding = async () =>
        (
          await db.query(
            "SELECT to_jsonb(b) - 'root_id' - 'ancestors' data, root_id,ancestors FROM google_svn_binding b WHERE id=$1",
            [childId],
          )
        ).rows[0];
      const originalBinding = await savedBinding();
      const switchRoot = (
        replace: string,
        folder: string,
        confirmSvn?: string,
      ) =>
        owner.request.post(path + '/root', {
          headers,
          data: { replace, folder, confirmSvn },
        });
      const lock = await db.connect();
      try {
        await lock.query('BEGIN');
        await lock.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1,5987))',
          [childId],
        );
        assert.equal((await switchRoot('project', 'middle')).status(), 409);
        assert.deepEqual(await savedBinding(), originalBinding);
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      // No confirmation is needed when all project links remain in scope.
      items[4].capabilities.canListChildren = false;
      assert.equal((await switchRoot('project', 'middle')).status(), 403);
      assert.deepEqual(await savedBinding(), originalBinding);
      items[4].capabilities.canListChildren = true;
      const narrowed = await switchRoot('project', 'middle');
      assert.equal(narrowed.status(), 200);
      assert.equal((await narrowed.json()).svnRetained, 1);
      assert.deepEqual(await savedBinding(), {
        ...originalBinding,
        root_id: 'middle',
        ancestors: ['my', 'project', 'middle', 'docs'],
      });
      assert.equal((await get('/folder?root=project')).status(), 404);
      const narrowedFolder = await (
        await get('/folder?root=middle&folder=docs')
      ).json();
      assert.equal(narrowedFolder.svn.id, childId);
      assert.equal(narrowedFolder.svn.reviewEnabled, true);
      assert.deepEqual(narrowedFolder.svn.ignore, ['*.tmp']);
      assert.equal(
        (await call(list)).structuredContent.bindings[0].bindingId,
        childId,
      );
      assert.equal((await switchRoot('middle', 'project')).status(), 200);
      assert.deepEqual((await savedBinding()).data, originalBinding.data);
      // A remaining registered root covers the link when the outer root is detached.
      assert.equal(
        (
          await owner.request.post(path + '/root', {
            headers,
            data: { folder: 'middle', add: true },
          })
        ).status(),
        200,
      );
      assert.equal(
        (
          await owner.request.delete(path + '/root?root=project', { headers })
        ).status(),
        200,
      );
      assert.equal((await savedBinding()).root_id, 'middle');
      assert.equal((await switchRoot('middle', 'project')).status(), 200);
      const extraLink = await bind(ownSvn, 'sibling');
      assert.equal(extraLink.status(), 201);
      const extraId = (await extraLink.json()).id;
      const conflict = await switchRoot('project', 'middle');
      assert.equal(conflict.status(), 409);
      const impact = (await conflict.json()).svnImpact;
      assert.equal(impact.retained, 1);
      assert.equal(impact.outside[0].name, '별도 업무');
      assert.equal((await savedBinding()).root_id, 'project');
      await db.query(
        "UPDATE google_svn_binding SET mcp_review_label='별도 업무' WHERE id=$1",
        [extraId],
      );
      assert.equal(
        (await switchRoot('project', 'middle', impact.token)).status(),
        409,
      );
      await btn('연결 정보').click();
      await page
        .getByRole('complementary', { name: '연결 정보' })
        .getByText('폴더 연결 관리', { exact: true })
        .click();
      await btn('연결 관리로 돌아가기').click();
      const pickerDialog = page.getByRole('dialog');
      await btn('업무 프로젝트 연결 변경').click();
      await pickerDialog.getByRole('button', { name: /업무 프로젝트/ }).click();
      await pickerDialog
        .getByRole('button', { name: '프로젝트', exact: true })
        .click();
      await btn('이 폴더로 변경').click();
      await pickerDialog.getByText('별도 업무', { exact: true }).waitFor();
      await shot('svn-transfer-confirm');
      await btn('취소').click();
      assert.equal((await savedBinding()).root_id, 'project');
      await btn('업무 프로젝트 연결 변경').click();
      await pickerDialog.getByRole('button', { name: /업무 프로젝트/ }).click();
      await pickerDialog
        .getByRole('button', { name: '프로젝트', exact: true })
        .click();
      await btn('이 폴더로 변경').click();
      await btn('해제 후 변경').click();
      await page.getByText(/SVN 연결 1개 유지 · 1개 해제/).waitFor();
      assert.equal(
        (
          await db.query('SELECT 1 FROM google_svn_binding WHERE id=$1', [
            extraId,
          ])
        ).rowCount,
        0,
      );
      assert.deepEqual((await savedBinding()).data, originalBinding.data);
      await btn('프로젝트 연결 변경').click();
      await pickerDialog
        .getByRole('button', { name: '업무 프로젝트', exact: true })
        .click();
      await btn('이 폴더로 변경').click();
      await page.getByText(/SVN 연결 1개 유지 · 0개 해제/).waitFor();
      assert.equal((await savedBinding()).root_id, 'project');
      assert.deepEqual((await savedBinding()).data, originalBinding.data);
      await shot('svn-transfer-success');
      items[4].parents = ['project'];
      items.splice(-2);
      await btn('드라이브 열기').click();
      await btn('설계').waitFor();
      const badge = btn('설계').locator('[data-svn=true]');
      await badge.waitFor();
      assert.equal(
        await badge.evaluate((el) =>
          getComputedStyle(el, '::after').backgroundImage.includes(
            'subversion.svg',
          ),
        ),
        true,
      );
      await shot('svn-linked-list');
      await btn('격자 보기').click();
      await page
        .locator('.file-grid-card .cover-glyph[data-svn=true]')
        .waitFor();
      await shot('svn-linked-grid');
      await btn('목록 보기').click();
      assert.equal(
        (
          await owner.request.delete(
            path + '/svn/' + childId + '?root=project',
            { headers },
          )
        ).status(),
        204,
      );
      await btn('목록 새로고침').click();
      await badge.waitFor({ state: 'detached' });
      await btn('설계').waitFor();
      assert.equal(await badge.count(), 0);
      await shot('folder');
      await page
        .locator('.drive-shell')
        .evaluate((el) => el.setAttribute('data-appearance', 'day'));
      await shot('day');
      const search = page.getByRole('searchbox', { name: '현재 폴더 검색' });
      await search.fill('요구');
      await btn('설계').waitFor({ state: 'hidden' });
      await btn('요구사항.xlsx').waitFor();
      assert.equal(await btn('설계').count(), 0);
      await search.fill('');
      await btn('설계').waitFor();
      await page.setViewportSize({ width: 390, height: 810 });
      await page.waitForFunction(() => {
        const table = document.querySelector('.file-table-scroll');
        return innerWidth === 390 && table && table.scrollWidth <= table.clientWidth + 1;
      });
      await shot('mobile');
      assert.ok(
        await page
          .locator('.file-table-scroll')
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      await page.setViewportSize({ width: 1300, height: 850 });
      await btn('설계').click();
      await btn('설계서.docx').waitFor();
      assert.equal((await get('/folder?folder=other&select=1')).status(), 404);
      assert.equal((await get('/open?item=secret')).status(), 404);
      assert.equal((await get('/open?item=shortcut')).status(), 404);
      assert.equal(
        (
          await owner.request.post(path + '/root', {
            headers,
            data: { folder: 'other' },
          })
        ).status(),
        409,
      );
      assert.equal(
        (
          await owner.request.post(
            base + '/' + id + '/upload?name=test&root=project&folder=project',
            {
              headers: {
                ...headers,
                'Content-Type': 'application/octet-stream',
              },
              data: Buffer.from('test'),
            },
          )
        ).status(),
        404,
      );
      const listed = await (await get('/folder?cursor=second')).json();
      assert.equal(
        listed.entries.find((e: { id: string }) => e.id === 'shared')
          .editableAtSource,
        false,
      );
      assert.equal(
        (await get('/open?item=child')).headers().location,
        'https://drive.google.com/open?id=child',
      );
      items[4].parents = ['other'];
      assert.equal((await get('/open?item=child')).status(), 404);
      items[4].parents = ['project'];
      moveDuringRead = true;
      assert.equal((await get('/folder?folder=docs')).status(), 404);
      moveDuringRead = false;
      items[4].parents = ['project'];
      partial = true;
      assert.equal((await get('/folder?folder=docs')).status(), 502);
      partial = false;
      extra = true;
      assert.equal((await get('/folder?folder=docs')).status(), 502);
      extra = false;
      revoked = true;
      const forbiddenPreview = await owner.request.get(
        path + '/folder?root=project',
        { headers: { 'X-Cibo-Folder-Preview': '1' } },
      );
      assert.equal(forbiddenPreview.status(), 409);
      assert.equal(
        forbiddenPreview.headers()['x-cibo-folder-access'],
        undefined,
      );
      assert.equal((await get('/folder')).status(), 409);
      revoked = false;
      assert.equal(
        (await other.request.delete(base + '/' + id, { headers })).status(),
        404,
      );
      await btn('연결 정보').click();
      const info = page.getByRole('complementary', { name: '연결 정보' });
      await info.getByText('폴더 연결 관리', { exact: true }).click();
      await info.getByText('Google Drive', { exact: true }).waitFor();
      await shot('google-info');
      await btn('연결 관리로 돌아가기').click();
      const settings = page.locator('.folder-links');
      await btn('폴더 추가').click();
      const dialog = page.getByRole('dialog');
      const choose = (name: string) =>
        dialog.getByRole('button', { name, exact: true }).click();
      await choose('다른 프로젝트');
      await choose('이 폴더 연결');
      await settings.getByText('다른 프로젝트', { exact: true }).waitFor();
      await nav
        .getByText('Google Drive · 다른 프로젝트', { exact: true })
        .waitFor();
      await shot('google-settings');
      await page.setViewportSize({ width: 390, height: 810 });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => resolve(true)),
            ),
          ),
      );
      await shot('settings-mobile');
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      await page.setViewportSize({ width: 1300, height: 850 });
      assert.equal((await get('/open?item=secret&root=other')).status(), 303);
      assert.equal((await get('/open?item=secret&root=project')).status(), 404);
      await settings
        .getByRole('button', { name: '다른 프로젝트', exact: true })
        .click();
      await btn('숨김.xlsx').waitFor();
      await btn('연결 정보').click();
      await info.getByText('폴더 연결 관리', { exact: true }).click();
      await btn('연결 관리로 돌아가기').click();
      const mutate = (body: object) =>
        owner.request.post(path + '/root', { headers, data: body });
      assert.equal(
        (await mutate({ folder: 'other', add: true })).status(),
        409,
      );
      assert.equal(
        (await mutate({ folder: 'other', replace: 'project' })).status(),
        409,
      );
      assert.equal(
        (await mutate({ folder: 'missing', replace: 'project' })).status(),
        404,
      );
      await btn('다른 프로젝트 연결 변경').click();
      await choose('취소');
      await btn('다른 프로젝트 연결 변경').click();
      await dialog.getByRole('button', { name: /업무 프로젝트/ }).click();
      await choose('설계');
      await shot('google-change');
      await choose('이 폴더로 변경');
      await btn('설계 연결 해제').waitFor();
      assert.equal((await get('/folder?root=other')).status(), 404);
      assert.equal(
        (await mutate({ folder: 'other', replace: 'other' })).status(),
        409,
      );
      // A separately registered child cannot bypass an existing parent binding.
      const parentBinding = await bind(ownSvn);
      assert.equal(parentBinding.status(), 201);
      const childRoot = await (await get('/folder?root=docs')).json();
      assert.equal(childRoot.svnBlocked, true);
      assert.equal(childRoot.svn, null);
      await settings.getByRole('button', { name: '설계', exact: true }).click();
      await page.getByText('이 폴더는 다른 시작 폴더의 SVN 연결에 포함되어 있습니다.', { exact: true }).waitFor();
      assert.equal(await btn('SVN 연결').count(), 0);
      await btn('연결 정보').click();
      await info.getByText('폴더 연결 관리', { exact: true }).click();
      await btn('연결 관리로 돌아가기').click();
      const duplicate = await owner.request.post(
        path + '/svn?root=docs&folder=docs',
        {
          headers,
          data: { connectionId: ownSvn, path: 'trunk' },
        },
      );
      assert.equal(duplicate.status(), 409);
      assert.equal(
        (
          await owner.request.delete(
            path + '/svn/' + (await parentBinding.json()).id + '?root=project',
            { headers },
          )
        ).status(),
        204,
      );
      assert.equal(
        (await (await get('/folder?root=docs')).json()).svnBlocked,
        false,
      );
      await btn('업무 프로젝트 연결 해제').click();
      await choose('해제 확인');
      await btn('업무 프로젝트 연결 해제').waitFor({ state: 'hidden' });
      assert.equal((await get('/folder?root=project')).status(), 404);
      assert.equal((await get('/open?root=docs&item=child')).status(), 303);
      await btn('설계 연결 해제').click();
      await btn('해제 확인').click();
      await settings.getByText('연결된 폴더가 없습니다.').waitFor();
      assert.equal(
        (await (await owner.request.get(base)).json()).connections[0].id,
        id,
      );
      assert.equal(exchanges, 1);
      assert.equal((await get('/open?item=child')).status(), 409);
      for (let n = 0; n < 9; n++)
        items.push(make('limit' + n, '폴더 ' + n, 'my'));
      const add = (folder: string) => mutate({ folder, add: true });
      const pair = await Promise.all([add('limit0'), add('limit0')]);
      assert.deepEqual(pair.map((r) => r.status()).sort(), [200, 409]);
      for (let n = 1; n < 8; n++)
        assert.equal((await add('limit' + n)).status(), 200);
      assert.equal((await add('limit8')).status(), 409);
      const nestedBind = await owner.request.post(
        path + '/svn?root=limit0&folder=limit0',
        { headers, data: { connectionId: ownSvn, path: 'trunk' } },
      );
      assert.equal(nestedBind.status(), 201);
      const unrelated = { replace: 'limit0', folder: 'limit8' };
      const prompted = await mutate(unrelated);
      assert.equal(prompted.status(), 409);
      const confirmSvn = (await prompted.json()).svnImpact.token;
      assert.equal((await get('/folder?root=limit0')).status(), 200);
      assert.equal(
        (await mutate({ ...unrelated, confirmSvn: 'wrong' })).status(),
        409,
      );
      const replaced = await mutate({ ...unrelated, confirmSvn });
      assert.equal(
        (
          await db.query('SELECT * FROM google_svn_binding WHERE drive_id=$1', [
            id,
          ])
        ).rowCount,
        0,
      );
      assert.equal(replaced.status(), 200);
      assert.equal((await replaced.json()).roots[0].id, 'limit8');
      assert.equal((await get('/folder?root=limit0')).status(), 404);
      assert.equal((await get('/open?item=child')).status(), 404);
      assert.equal(
        (await owner.request.delete(base + '/' + id, { headers })).status(),
        204,
      );
      assert.equal((await get('/folder')).status(), 404);
      const start = async () =>
        new URL(
          (
            await (
              await owner.request.post(base + '/start', {
                headers,
                data: { provider: 'google' },
              })
            ).json()
          ).url,
        );
      const auth = await start();
      const state = auth.searchParams.get('state')!;
      const callbackUrl = auth.searchParams.get('redirect_uri')!;
      const deniedUrl = callbackUrl + '?error=access_denied&state=' + state;
      assert.match(
        (await owner.request.get(deniedUrl, { maxRedirects: 0 })).headers()
          .location,
        /personalDrive=denied/,
      );
      assert.match(
        (await owner.request.get(deniedUrl, { maxRedirects: 0 })).headers()
          .location,
        /personalDrive=failed/,
      );
      assert.equal(exchanges, 1);
      const auth2 = await start();
      challenge = auth2.searchParams.get('code_challenge')!;
      const finish =
        callbackUrl + '?code=test&state=' + auth2.searchParams.get('state');
      assert.match(
        (await other.request.get(finish, { maxRedirects: 0 })).headers()
          .location,
        /personalDrive=failed/,
      );
      assert.match(
        (await owner.request.get(finish, { maxRedirects: 0 })).headers()
          .location,
        /personalDrive=connected/,
      );
      const newId = (await (await owner.request.get(base)).json())
        .connections[0].id;
      const otherPath = base + '/google/' + newId;
      await Promise.all(
        [1, 2].map(async () =>
          assert.equal(
            (await owner.request.get(otherPath + '/folder')).status(),
            200,
          ),
        ),
      );
      assert.equal(refreshed, 2);
      assert.equal(
        (
          await owner.request.post(otherPath + '/root', {
            headers,
            data: { folder: 'project' },
          })
        ).status(),
        200,
      );
      removeDuringRead = true;
      assert.equal(
        (await owner.request.get(otherPath + '/folder?folder=docs')).status(),
        404,
      );
      assert.equal(
        (await owner.request.get(otherPath + '/folder')).status(),
        404,
      );
      const both = new URL(
        (
          await (
            await owner.request.post(base + '/start', {
              headers,
              data: { provider: 'google', write: true },
            })
          ).json()
        ).url,
      );
      assert.equal(
        both.searchParams.get('scope'),
        'https://www.googleapis.com/auth/drive',
      );
      const accepted = await owner.request.get(
        callbackUrl + '?code=upgrade&state=' + both.searchParams.get('state'),
        { maxRedirects: 0 },
      );
      assert.match(accepted.headers().location, /personalDrive=connected/);
      const combined = (await (await owner.request.get(base)).json())
        .connections[0];
      const combinedPath = base + '/google/' + combined.id;
      assert.equal(
        (
          await owner.request.post(combinedPath + '/root', {
            headers,
            data: { folder: 'project' },
          })
        ).status(),
        200,
      );
      assert.equal(
        (
          await (
            await owner.request.get(combinedPath + '/folder?root=project')
          ).json()
        ).syncWritable,
        true,
      );
    } catch (e) {
      await shot('failure');
      console.log((await page.locator('body').innerText()).slice(-420));
      throw e;
    }
  },
);
