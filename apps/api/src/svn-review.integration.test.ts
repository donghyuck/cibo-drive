import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { driveRouter } from './drive.js';
import { migrate } from './database.js';
import { objectStorage } from './object-storage.js';

test('read-only SVN status, nested badges, tabs and safe selection', async (t) => {
  const connectionString = process.env.DATABASE_URL!;
  assert.ok(
    ['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname),
  );
  const schema = 'review_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Pool({ connectionString });
  await setup.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString,
    options: '-c search_path=' + schema,
  });
  const storage = objectStorage(process.env, db);
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    storage.closeStorage();
    await db.end();
    await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
    await setup.end();
  });
  await migrate(db);
  const previewGate = Promise.withResolvers<void>(),
    readGate = Promise.withResolvers<void>(),
    failureGate = Promise.withResolvers<void>(),
    saveGate = Promise.withResolvers<void>();
  t.after(() => {
    previewGate.resolve();
    readGate.resolve();
    saveGate.resolve();
  });
  app.post(
    '/api/svn-folder-sync/:id/apply',
    express.json(),
    async (req, res) => {
      if (!simulate || req.get('accept') !== 'text/event-stream')
        return res.sendStatus(400);
      requests.push(req.body);
      res.type('text/event-stream');
      const write = (data: object) =>
        res.write('data: ' + JSON.stringify(data) + '\n\n');
      if (requests.length === 1) {
        const raw = Buffer.from(
          'data: ' +
            JSON.stringify({
              type: 'progress',
              phase: 'reading',
              index: 2,
              total: 4,
              path: '자료/계획안.xlsx',
            }) +
            '\n\n',
        );
        const cut = raw.indexOf('계획안') + 1;
        res.write(raw.subarray(0, cut));
        res.write(raw.subarray(cut));
        await readGate.promise;
        write({ type: 'progress', phase: 'finalizing' });
        write({
          type: 'result',
          applied: 6,
          next: { after: 'next', token: 'test-2' },
        });
      } else if (requests.length > 2) {
        write({ type: 'progress', phase: 'verifying' });
        await failureGate.promise;
        write({ type: 'error', error: '모의 연결 중단' });
      } else {
        write({
          type: 'progress',
          phase: 'saving',
          index: 2,
          total: 3,
          path: '검토.txt',
        });
        await saveGate.promise;
        write({ type: 'result', applied: 3, next: null });
      }
      res.end();
    },
  );
  app.use(
    '/api',
    driveRouter({
      db,
      ...storage,
      origin,
      masterSubject: 'owner',
      clientId: 'fixture',
      verify: async () => ({ subject: 'owner', email: 'owner@example.test' }),
    }),
  );
  app.use(express.static('apps/web/out'));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({locale:'ko-KR',viewport: { width: 1320, height: 860 },
  });
  page.setDefaultTimeout(5500);
  const login = await page.request.post(origin + '/api/login', {
    headers: { Origin: origin },
    data: { credential: 'owner' },
  });
  assert.equal(login.status(), 204);
  const actor = (
    await db.query(
      "SELECT acnt_idntfr AS id FROM user_acnt WHERE oidc_subject='owner'",
    )
  ).rows[0].id;
  await db.query(
    "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'admin') ON CONFLICT DO NOTHING",
    [actor],
  );
  const connection = randomUUID();
  await db.query(
    "INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,'https://example.test/svn/products','editor','unused')",
    [connection, actor],
  );
  const root = (
    await db.query(
      'SELECT artcl_idntfr id FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1',
    )
  ).rows[0].id;
  const add = async (parent: string, name: string, file = false) =>
    (
      await db.query(
        'INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key) VALUES (1,$1,$2,$3) RETURNING artcl_idntfr id',
        [parent, name, file ? randomUUID() : null],
      )
    ).rows[0].id;
  const folder = await add(root, '업무 프로젝트');
  await db.query(
    "INSERT INTO svn_folder_policy(folder_id,space_id,connection_id,directory,allow_create) VALUES($1,1,$2,'2026/docs',true)",
    [folder, connection],
  );
  const sub = await add(folder, '계획');
  const labeledFile=await add(sub, '일정.xlsx', true);
  const otherFile=await add(folder, '제안서.pdf', true);
  await add(folder, '이전작업', false);
  const labels=origin+'/api/labels';
  const headers={Origin:origin};
  const definition={name:'경기도교육청',color:'teal',inherit:true,aliases:['GOE'],description:'역량진단'};
  const created=await page.request.post(labels,{headers,data:{label:definition}});
  assert.equal(created.status(),200,await created.text());
  const tag=await created.json();
  const assign=async(item:string,assigned:boolean,revision=1)=>page.request.put(labels+'/assignment?provider=team&item='+item,{headers,data:{id:tag.id,revision,assigned}});
  const view=async(item:string)=>(await page.request.get(labels+'?provider=team&item='+item)).json();
  assert.equal((await assign(folder,true)).status(),200);
  assert.equal((await view(labeledFile)).labels[0].inherited,true);
  assert.equal((await view(sub)).labels[0].svn,true);
  assert.equal((await view(root)).labels[0].svn,false);
  assert.equal((await view(sub)).svn.directory,'2026/docs');
  assert.equal((await assign(labeledFile,true)).status(),200);
  await db.query('UPDATE doc_artcl SET up_artcl_idntfr=$1 WHERE artcl_idntfr=$2',[root,labeledFile]);
  const moved=await view(labeledFile);
  assert.equal(moved.labels[0].inherited,false);
  assert.equal(moved.labels[0].direct,true);
  assert.equal(moved.svn,null);
  await db.query('UPDATE doc_artcl SET up_artcl_idntfr=$1 WHERE artcl_idntfr=$2',[sub,labeledFile]);
  assert.equal((await assign(labeledFile,false)).status(),200);
  assert.equal((await page.request.put(labels+'/'+tag.id,{headers,data:{revision:1,label:{...definition,inherit:false,name:'교육청'}}})).status(),200);
  assert.equal((await view(labeledFile)).labels[0].inherited,false);
  assert.equal((await view(folder)).labels[0].svn,true);
  assert.equal((await assign(folder,false)).status(),409);
  assert.equal((await page.request.put(labels+'/'+tag.id,{headers,data:{revision:2,label:definition}})).status(),200);
  assert.equal((await assign(randomUUID(),true,3)).status(),404);
  await db.query("UPDATE doc_space_acs_authrt SET team_role_cd='viewer' WHERE acnt_idntfr=$1",[actor]);
  assert.equal((await assign(folder,false,3)).status(),403);
  assert.equal((await page.request.delete(labels+'/'+tag.id,{headers,data:{revision:3}})).status(),403);
  await db.query("UPDATE doc_space_acs_authrt SET team_role_cd='admin' WHERE acnt_idntfr=$1",[actor]);
  const batch=async (items:string[])=>page.request.post(labels+'/batch?provider=team&item='+folder,{headers,data:{items,labels:[{id:tag.id,revision:3}]}});
  assert.equal((await batch([sub,labeledFile])).status(),404);
  assert.equal((await view(sub)).labels[0].direct,false);
  assert.equal((await (await batch([sub,otherFile])).json()).added,2);
  assert.equal((await (await batch([sub,otherFile])).json()).added,0);
  assert.equal((await view(otherFile)).labels[0].direct,true);
  const changes = [
    {
      path: '계획/일정.xlsx',
      folder: false,
      size: 13312,
      action: 'update',
      choice: 'a',
    },
    { path: '분석', folder: true, size: 0, action: 'create', choice: 'x' },
    { path: '분석/자료', folder: true, size: 0, action: 'create', choice: 'y' },
    {
      path: '분석/자료/요청서.xlsx',
      folder: false,
      size: 1010,
      action: 'create',
      choice: 'z',
    },
    {
      path: '요약.pdf',
      folder: false,
      size: 3500,
      action: 'create',
      choice: 's',
    },
    { path: '계획/신규', folder: true, size: 0, action: 'create', choice: 'b' },
    {
      path: '계획/신규/' + '긴파일명_'.repeat(32) + 'v1.docx',
      folder: false,
      size: 4096,
      action: 'create',
      choice: 'c',
    },
    { path: '이전작업', folder: true, size: 0, action: 'delete', choice: 'd' },
    {
      path: '기존 자료',
      folder: true,
      size: 0,
      action: 'delete',
      choice: 'e',
      afterChildren: true,
      reason: '하위 항목 처리 후 다시 확인',
    },
  ];
  let simulate = false;
  const requests: any[] = [];
  let reads = 0,
    writes = 0;
  await page.route('https://**', (route) => route.abort());
  await page.route('**/api/svn-commit/**', (route) => {
    if (route.request().method() !== 'GET') {
      writes++;
      return route.abort();
    }
    if (route.request().url().includes('/status?')) {
      reads++;
      return route.fulfill({
        json: {
          checkedAt: new Date().toISOString(),
          revision: 26270,
          canPull: true,
          canPush: true,
          receive: changes,
          fileUpdates:[{...changes[0],id:labeledFile,conflict:false}],
          send: [
            {
              path: '제안서.pdf',
              folder: false,
              size: 1024,
              action: 'modify',
              author: 'editor',
              group: otherFile,
              id: otherFile,
            },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        accounts: [
          { id: connection, owner: true, enabled: true, username: 'editor' },
        ],
        history: [],
      },
    });
  });
  let overwriteRequest:Record<string,unknown>|undefined;
  await page.route('**/api/svn-folder-sync/**', async (route) => {
    const body=route.request().postDataJSON();
    if(body.overwriteId===labeledFile){
      if(route.request().url().endsWith('/preview'))
        return route.fulfill({json:{token:'single',changes:[changes[0]]}});
      overwriteRequest=body;
      return route.fulfill({contentType:'text/event-stream',body:'data: {"type":"result","applied":1,"next":null}\n\n'});
    }
    if (!simulate) {
      writes++;
      return route.abort();
    }
    if (route.request().url().endsWith('/preview')) {
      await previewGate.promise;
      return route.fulfill({ json: { token: 'test', changes } });
    }
    return route.continue();
  });
  await page.goto(origin);
  await page.locator('.drive-overview-open').first().click();
  const open = (name: string) =>
    page
      .getByRole('button', { name: new RegExp('^' + name + ' ') })
      .filter({ hasText: name })
      .first()
      .click();
  const menu = page.getByRole('button', {
    name: '업무 프로젝트 작업',
    exact: true,
  });
  for (const action of ['휴지통으로 이동', 'SVN 연결 해제']) {
    await menu.click();
    await page
      .locator('.file-actions')
      .getByRole('button', { name: action })
      .click();
    const impact = page.locator('.entry-dialog .svn-impact');
    await impact.waitFor();
    assert.match(await impact.innerText(), /하위 폴더 2개 · 파일 2개/);
    assert.match(
      await impact.innerText(),
      /SVN 저장소의 원본은 변경되지 않습니다/,
    );
    if (process.env.SVN_SCREENSHOTS)
      await page.screenshot({
        path:
          process.env.SVN_SCREENSHOTS +
          '/' +
          (action.startsWith('SVN') ? 'unlink' : 'trash-linked') +
          '.png',
      });
    await page.keyboard.press('Escape');
  }
  await open('업무 프로젝트');
  const bar = page.locator('.content > .svn-bar');
  const dialog = page.getByRole('dialog', { name: 'SVN 변경 검토' });
  const screenshot = async (name: string) => {
    if (process.env.SVN_SCREENSHOTS)
      await page.screenshot({
        path: process.env.SVN_SCREENSHOTS + '/' + name + '.png',
      });
  };
  try {
    await bar.getByText('r26270').waitFor();
    await page.locator('.drive-labels .label-chip').getByLabel('SVN 공유').waitFor();
    await screenshot('team-label');
    await page.locator('.td-details-toggle').click();
    await page.locator('.td-inspector').getByText('팀 드라이브 → SVN · 커밋').waitFor();
    await page.getByRole('button',{name:'설정 편집',exact:true}).click();
    const policy=page.getByRole('dialog',{name:'SVN 연결 설정'});
    await policy.getByRole('group',{name:/팀 드라이브 → SVN/}).getByLabel('생성').check();
    assert.ok(await policy.getByRole('group',{name:/SVN → 팀 드라이브/}).getByLabel('생성').isChecked());
    assert.ok(!(await policy.getByRole('group',{name:/팀 드라이브 → SVN/}).getByLabel('삭제').isChecked()));
    await screenshot('team-commit-policy');
    await page.keyboard.press('Escape');
    await page
      .locator('.td-inspector')
      .getByRole('button', { name: 'SVN 연결 해제', exact: true })
      .click();
    await page.locator('.entry-dialog .svn-impact').waitFor();
    await screenshot('unlink-details');
    await page
      .locator('.entry-dialog')
      .getByRole('button', { name: '취소' })
      .click();
    await page.locator('.td-inspector-close').click();
    await page.getByRole('button', { name: '목록 보기', exact: true }).click();
    await page.locator('.file-table .svn-mark').first().waitFor();
    assert.equal(await page.locator('.file-table .svn-mark').count(), 5);
    await screenshot('list');
    await page.getByRole('checkbox',{name:'제안서.pdf 선택'}).check();
    await screenshot('team-commit-selection');
    await page.getByRole('button',{name:'SVN 커밋 1개',exact:true}).click();
    await dialog.getByText('제안서.pdf',{exact:false}).first().waitFor();
    assert.equal(await dialog.locator('tbody tr').count(),1);
    assert.equal(await page.getByLabel('커밋 메시지').inputValue(),'제안서.pdf 수정');
    await screenshot('team-commit-single');
    await page.keyboard.press('Escape');
    await page.getByRole('checkbox',{name:'제안서.pdf 선택'}).uncheck();
    assert.equal(await page.locator('tr[data-svn-only]').count(), 2);
    assert.equal(await page.locator('tr[data-svn-only] input').count(), 0);
    await page
      .getByRole('button', { name: '분석 · 미가져옴 · 폴더 탐색' })
      .click();
    const browserDialog = page.getByRole('dialog', { name: 'SVN 폴더 탐색' });
    await browserDialog.locator('.svn-browser-name').click();
    await browserDialog
      .getByText('요청서.xlsx', { exact: false })
      .first()
      .waitFor();
    await screenshot('browse');
    await browserDialog
      .getByRole('button', { name: '이 폴더 가져오기' })
      .click();
    const scoped = page.getByRole('dialog', { name: '선택 경로 가져오기' });
    assert.equal(await scoped.locator('tbody tr').count(), 3);
    assert.match(await scoped.innerText(), /상위 폴더 포함/);
    await screenshot('scoped');
    await page.keyboard.press('Escape');
    await bar.getByRole('button', { name: '전체 동기화' }).click();
    const all = page.getByRole('dialog', { name: '전체 동기화' });
    assert.equal(await all.locator('tbody tr').count(), 9);
    assert.match(await all.innerText(), /휴지통 이동 2/);
    assert.match(await all.locator('footer').innerText(), /승인 및 반영 9/);
    await screenshot('all');
    await page.keyboard.press('Escape');
    await bar.locator('.svn-primary').click();
    await dialog.waitFor();
    assert.equal(
      await dialog.getByRole('checkbox', { name: '이전작업' }).isChecked(),
      false,
    );
    assert.match(await dialog.locator('footer').innerText(), /가져오기 7/);
    assert.equal(
      await dialog
        .locator('.svn-scroll')
        .evaluate((el) => el.scrollWidth > el.clientWidth),
      true,
    );
    await screenshot('dialog');
    const itemSelection = dialog.getByRole('checkbox', { name: '이전작업' });
    assert.equal(await itemSelection.evaluate(el => getComputedStyle(el).borderRadius), '50%');
    await itemSelection.check();
    assert.ok(await dialog.locator('.svn-primary').isDisabled());
    await dialog
      .getByRole('checkbox', { name: '계획/신규', exact: true })
      .uncheck();
    assert.equal(await dialog.locator('tbody input:checked').count(), 6);
    await dialog.getByRole('button', { name: /커밋 1/ }).click();
    await dialog.getByText('제안서.pdf').waitFor();
    await dialog.getByRole('button', { name: /확인 필요 1/ }).click();
    await dialog.getByText('하위 항목 처리 후 다시 확인').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '격자 보기', exact: true }).click();
    assert.equal(await page.locator('.grid .svn-mark').count(), 5);
    await page.locator('.grid .filename').filter({ hasText: '계획' }).click();
    await page.locator('.grid .svn-mark').first().waitFor();
    assert.equal(await page.locator('.grid .svn-mark').count(), 2);
    await page.setViewportSize({ width: 390, height: 780 });
    await page.getByRole('button',{name:'일정.xlsx SVN 업데이트',exact:true}).click();
    const single=page.getByRole('dialog',{name:'SVN 업데이트',exact:true});
    await single.getByText('SVN · 계획/일정.xlsx').waitFor();
    assert.ok(await single.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await screenshot('single-update-mobile');
    await page.keyboard.press('Escape');
    await page.getByRole('checkbox',{name:'일정.xlsx 선택',exact:true}).check();
    await page.getByRole('button',{name:'SVN 업데이트',exact:true}).click();
    assert.equal(overwriteRequest,undefined);
    await single.getByRole('button',{name:'이 파일만 덮어쓰기'}).click();
    await bar.getByText('동기화 완료 · 1개 반영').waitFor();
    assert.deepEqual(overwriteRequest,{token:'single',includeHidden:false,includeSubfolders:true,
      overwriteId:labeledFile,overwriteConfirmed:true,selection:['a'],full:false,deleteConfirmed:false});
    const checked=page.getByRole('checkbox',{name:'일정.xlsx 선택',exact:true});
    if(await checked.isChecked())await checked.uncheck();
    await screenshot('mobile');
    await bar.locator('.svn-primary').click();
    await dialog.waitFor();
    await screenshot('mobile-dialog');
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1360, height: 860 });
    await page
      .locator('.drive-shell')
      .evaluate((el) => el.setAttribute('data-appearance', 'day'));
    await screenshot('day');
    const middle = page
      .locator('.crumbs')
      .getByRole('button', { name: '업무 프로젝트', exact: true });
    const style = await middle.evaluate((el) => ({
      color: getComputedStyle(el).color,
      backgroundColor: getComputedStyle(el).backgroundColor,
    }));
    const contrast = (() => {
      const color = (s: string) =>
        s
          .match(/\d+/g)!
          .slice(0, 3)
          .map(Number)
          .map((v) => v / 255)
          .map((x) =>
            x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4,
          );
      const lum = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

      const fg = lum(color(style.color)),
        bg = lum(color(style.backgroundColor));
      return style.backgroundColor === 'rgba(0, 0, 0, 0)'
        ? 0
        : (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    })();
    assert.ok(contrast >= 4.5, 'day breadcrumb contrast: ' + contrast);
    await bar.locator('.svn-primary').click();
    await screenshot('day-dialog');
    assert.equal(writes, 0);
    assert.ok(reads >= 1);
    await page.keyboard.press('Escape');
    // Intercept both requests. No actual SVN or Drive writes are made.
    simulate = true;
    await bar.getByRole('button', { name: '전체 동기화' }).click();
    await all.locator('.svn-primary').click();
    const meter = all.getByRole('region', { name: 'SVN 동기화 진행 상황' });
    await meter.getByText('변경 목록 확인 중').waitFor();
    assert.ok(await all.locator('.svn-primary').isDisabled());
    previewGate.resolve();
    await meter.getByText('계획안.xlsx').waitFor();
    assert.match(await meter.innerText(), /0 \/ 9/);
    await page.keyboard.press('Escape');
    await all.waitFor({ state: 'hidden' });
    await bar.getByText('계획안.xlsx').waitFor();
    const reopen = bar.getByRole('button', { name: '진행 상황 보기' });
    await reopen.click();
    await meter.getByText('계획안.xlsx').waitFor();
    await all.getByRole('button', { name: '닫기', exact: true }).click();
    await all.waitFor({ state: 'hidden' });
    assert.equal(requests.length, 1);
    readGate.resolve();
    await bar.getByText('검토.txt').waitFor();
    assert.match(await bar.innerText(), /6 \/ 9 · 66%/);
    assert.equal(
      await bar.getByRole('button', { name: '전체 동기화' }).count(),
      0,
    );
    await screenshot('background-sync');
    await page
      .locator('.crumbs')
      .getByRole('button', { name: '업무 프로젝트', exact: true })
      .click();
    await page.locator('.grid .filename').filter({ hasText: '계획' }).waitFor();
    await bar.getByText('검토.txt').waitFor();
    await reopen.click();
    await meter.getByText('검토.txt').waitFor();
    assert.match(await meter.innerText(), /6 \/ 9/);
    await screenshot('sync-progress');
    await page.setViewportSize({ width: 390, height: 780 });
    await screenshot('sync-progress-mobile');
    await all.getByRole('button', { name: '백그라운드로 전환' }).click();
    await all.waitFor({ state: 'hidden' });
    await screenshot('background-mobile');
    assert.ok(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth));
    saveGate.resolve();
    await bar.getByText('동기화 완료 · 9개 반영').waitFor();
    assert.equal(requests.length, 2);
    assert.ok(
      requests.every(
        (r) => r.full && r.deleteConfirmed && r.selection.length === 9,
      ),
    );
    assert.deepEqual(requests[0].selection, requests[1].selection);
    assert.equal(requests[1].after, 'next');
    await page.setViewportSize({ width: 1360, height: 860 });
    await bar.getByRole('button', { name: '전체 동기화' }).click();
    await all.locator('.svn-primary').click();
    await meter.getByText('최신 상태 대조 중').waitFor();
    await page.keyboard.press('Escape');
    await all.waitFor({ state: 'hidden' });
    failureGate.resolve();
    await bar.getByText(/동기화 중단.*모의 연결 중단/).waitFor();
    assert.equal(requests.length, 3);
    assert.equal(writes, 0);
  } catch (e) {
    previewGate.resolve();
    readGate.resolve();
    failureGate.resolve();
    saveGate.resolve();
    await screenshot('failure');
    console.log((await page.locator('body').innerText()).slice(-450));
    throw e;
  }
});
