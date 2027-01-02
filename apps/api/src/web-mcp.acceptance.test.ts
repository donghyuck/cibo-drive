import {joinTeam} from './team-invite.fixture.test.js';
import { materializeComparisonPassages } from './comparison-passages.js';
import { execFileSync } from 'node:child_process';
import { recordUsage } from './embedding-usage.js';
// Exercise file links and evidence search through the web UI and MCP transport.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pg from 'pg';
import { chromium, type Page } from 'playwright-core';
import {
  GetObjectCommand,
  DeleteObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { driveRouter } from './drive.js';
import { pruneHistory } from './file-versions.js';
import { transaction } from './drive-db.js';
import { disposeReplacedObject } from './drive-create.js';
import { migrate } from './database.js';
import { embeddingProvider, indexNext } from './embeddings.js';
import { catalogNext } from './document-catalog.js';
import { extractNext, thumbnailNext } from './document-text.js';

test(
  'existing web links and the same MCP client follow file changes and current permissions',
  // This single scenario keeps live clients across all browser, extraction and ACL transitions.
  // Individual browser actions still time out after 8s.
  { timeout: 240000 },
  async (t) => {
    const env = process.env;
    assert.ok(
      env.DATABASE_URL &&
        env.S3_ENDPOINT &&
        env.S3_BUCKET &&
        env.S3_ACCESS_KEY_ID &&
        env.S3_SECRET_ACCESS_KEY,
    );
    const schema = 'accept_' + randomUUID().replaceAll('-', '');
    const adminDb = new pg.Pool({ connectionString: env.DATABASE_URL });
    await adminDb.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString: env.DATABASE_URL,
      options: '-c search_path=' + schema,
    });
    const s3 = new S3Client({
      region: env.S3_REGION ?? 'us-east-1',
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      },
    });
    const bucket = env.S3_BUCKET;
    t.after(async () => {
      try {
        if (
          (
            await db.query(
              "SELECT to_regclass(current_schema()||'.doc_artcl') AS rel",
            )
          ).rows[0].rel
        ) {
          for (const { key } of (
            await db.query(
              'SELECT s3_objt_key::text AS key FROM doc_artcl WHERE s3_objt_key IS NOT NULL UNION SELECT s3_objt_key::text FROM doc_artcl_ver UNION SELECT s3_objt_key FROM objt_del_wait',
            )
          ).rows)
            await s3.send(
              new DeleteObjectCommand({ Bucket: bucket, Key: key }),
            );
        }
      } finally {
        await db.end();
        await adminDb.query('DROP SCHEMA ' + schema + ' CASCADE');
        await adminDb.end();
        s3.destroy();
      }
    });
    await migrate(db);
    const backupDirectory = await mkdtemp(join(tmpdir(), 'cibo-backup-settings-'));
    t.after(() => rm(backupDirectory, { recursive: true, force: true }));
    const archiveName = 'cibo-20260101T030000Z.tar.gz.age';
    await mkdir(join(backupDirectory, 'status'));
    const backupStatusFile = join(backupDirectory,'status/latest.json');
    const backupBaseline = Date.now();
    await writeFile(backupStatusFile, JSON.stringify({startedAt:new Date(backupBaseline).toISOString(),outcome:'failed'}));
    await writeFile(join(backupDirectory, 'status/archives.json'), JSON.stringify({
      lastDeletion: null, files: [{name: archiveName, size: 1024, at: '2026-01-01T03:00:00Z'}],
    }));
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    // Browser tasks can leave the API request pool idle between uploads.
    // Keep the fixture socket alive across reader navigation without retrying writes.
    server.keepAliveTimeout = 120_000;
    await once(server, 'listening');
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        }),
    );
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const meter = (event: Parameters<typeof recordUsage>[1]) => recordUsage(db,event);
    app.post('/fixture-embedding',express.json(),(req,res)=>{
      const {model,input}=req.body;
      res.json({model, data:input.map((text:string,index:number)=>({index,embedding:[text.length,1]})),
        usage:model==='unreported'?undefined:{total_tokens:125}});
    });
    const fixtureModel = {CIBO_EMBED_URL:origin+'/fixture-embedding',CIBO_EMBED_MODEL:'acceptance',
      CIBO_EMBED_DIMENSIONS:'2',CIBO_EMBED_USD_PER_MILLION:'0.02'};
    const embeddings = embeddingProvider(env.CIBO_ACCEPTANCE_EMBED_MODEL
      ? {...env,CIBO_EMBED_MODEL:env.CIBO_ACCEPTANCE_EMBED_MODEL}:fixtureModel,meter)!;
    app.use(
      '/api',
      driveRouter({
        origin,
        backupDirectory,
        db,
        s3,
        bucket,
        embeddings,
        clientId: 'fixture',
        masterSubject: 'owner',
        verify: async (credential) => {
          if (!['owner', 'editor'].includes(credential))
            throw Error('Unknown fixture identity');
          return {
            subject: credential,
            picture: credential === 'owner' ? 'https://lh3.googleusercontent.com/fixture-avatar' : undefined,
            email: credential + '@example.invalid',
          };
        },
      }),
    );
    app.use(
      express.static(fileURLToPath(new URL('../../web/out/', import.meta.url))),
    );
    const browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
    });
    t.after(() => browser.close());
    // A fixture credential exercises the redesigned sign-in entry without a live Google account.
    const languagePage=await browser.newPage({locale:'en-US'});
    await languagePage.goto(origin);
    await languagePage.getByRole('button',{name:'Sign in',exact:true}).waitFor();
    await languagePage.getByRole('combobox',{name:'Display language'}).selectOption('ko');
    await languagePage.getByRole('button',{name:'로그인',exact:true}).waitFor();
    await languagePage.reload();
    await languagePage.getByRole('button',{name:'로그인',exact:true}).waitFor();
    await languagePage.getByRole('combobox',{name:'표시 언어'}).selectOption('en');
    await languagePage.getByRole('button',{name:'Sign in',exact:true}).waitFor();
    await languagePage.goto(origin+'/about.html');
    await languagePage.getByRole('heading',{level:1,name:'Bring your work together'}).waitFor();
    for(const caption of ['Copy from MYBOX to a team folder','SVN · Review changes before syncing','Email · Review the recipient and draft']){
      const shot=languagePage.getByRole('button',{name:'Enlarge · '+caption,exact:true}).first();
      await shot.click();
      const preview=languagePage.getByRole('dialog',{name:caption,exact:true});
      await preview.getByRole('img').evaluate(el=>(el as HTMLImageElement).decode());
      await preview.getByRole('button',{name:'Close'}).click();
      await preview.waitFor({state:'hidden'});
    }
    await languagePage.goto(origin+'/privacy.html');
    await languagePage.getByRole('heading',{name:'Privacy policy',exact:true}).waitFor();
    await languagePage.goto(origin+'/terms.html');
    await languagePage.getByRole('heading',{name:'Terms of service',exact:true}).waitFor();
    await languagePage.close();
    const signInContext = await browser.newContext({locale:'ko-KR'});
    await signInContext.route('https://accounts.google.com/gsi/client', route =>
      route.fulfill({ contentType: 'application/javascript', body: `
        let onCredential;
        window.google = { accounts: { id: {
          initialize(options) { onCredential = options.callback; },
          renderButton(parent) {
            const button = document.createElement('button');
            button.textContent = '시험 계정 선택';
            button.onclick = () => onCredential({credential:'owner'});
            parent.replaceChildren(button);
          }
        } } };
      ` }));
    const avatar = 'https://lh3.googleusercontent.com/fixture-avatar';
    await signInContext.route(avatar, route => route.fulfill({contentType:'image/png',
      body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWO8AAAAASUVORK5CYII=','base64')}));
    const landing = await signInContext.newPage();
    await landing.goto(origin);
    await landing.getByRole('button', {name:'로그인',exact:true}).click();
    await landing.getByRole('dialog', {name:'Cibo Drive 로그인'}).getByRole('button', {name:'시험 계정 선택'}).click();
    const accountMenu = landing.locator('#desktop-sidebar summary[aria-label="계정 메뉴"]');
    await accountMenu.click();
    await landing.getByRole('button', { name: '로그아웃', exact: true }).waitFor();
    await landing.locator('#desktop-sidebar .account-help > summary').click();
    const help = landing.locator('#desktop-sidebar').getByRole('navigation', { name: '서비스 안내' });
    for (const [title, href] of [
      ['서비스 소개', '/about'], ['사용 가이드','/guide'], ['고객지원','/support'], ['서비스 이용약관', '/terms'], ['개인정보 처리방침', '/privacy'],
    ]) {
      const link = help.getByRole('link', { name: title, exact: true });
      assert.equal(await link.getAttribute('href'), href);
      assert.equal(await link.getAttribute('target'), '_blank');
    }
    await landing.locator('#desktop-sidebar .account-help > summary').press('Escape');
    await help.waitFor({ state: 'hidden' });
    await landing.getByRole('button', { name: '설정', exact: true }).click();
    await landing.getByRole('button', { name: '테마 설정', exact: true }).click();
    const screenSettings = landing.locator('.theme-settings');
    await screenSettings.getByText('주간',{exact:true}).click();
    await screenSettings.getByLabel('액센트',{exact:true}).fill('#26697a');
    assert.equal(await landing.locator('.drive-shell').evaluate(el=>getComputedStyle(el).getPropertyValue('--accent').trim()),'#26697a');
    await landing.getByRole('button', { name: '작업 공간으로 돌아가기' }).click();
    assert.equal(await landing.locator('.drive-shell').getAttribute('data-appearance'), 'day');
    const accountImage = landing.locator('.desktop-rail .avatar img');
    await accountImage.waitFor();
    await accountImage.evaluate(async el => { await (el as HTMLImageElement).decode(); });
    assert.equal(await accountImage.getAttribute('referrerpolicy'),'no-referrer');
    assert.equal((await (await landing.request.get(origin+'/api/me')).json()).picture,avatar);
    await signInContext.route(avatar, route => route.abort());
    const homeViewport=landing.viewportSize()!;
    const accountUrl=origin+'/api/admin/accounts';
    let startupAccountReads=0;
    await landing.route(accountUrl,route=>{
      startupAccountReads++;
      return route.continue();
    });
    try {
      for (const width of [1440,420]) {
        await landing.setViewportSize({width,height:900});
        const sessionPending=Promise.withResolvers<void>();
        const startupSessionUrl=origin+'/api/me';
        await landing.route(startupSessionUrl,async route=>{
          await sessionPending.promise;
          await route.continue();
        });
        const startup=landing.getByRole('region',{name:'Cibo Drive 시작'});
        try {
          await landing.reload({waitUntil:'domcontentloaded'});
          const status=startup.getByRole('status').filter({hasText:'세션을 확인하는 중…'});
          await status.waitFor();
          assert.equal(await status.evaluate(el=>getComputedStyle(el).animationDelay),'0.24s');
          assert.equal(await startup.locator('.content-skeleton').count(),0);
          assert.equal(await landing.locator('.drive-masthead,.drive-landing').count(),0);
        } finally {sessionPending.resolve();}
        await landing.locator('.ux-findbar input').waitFor();
        await startup.waitFor({state:'hidden'});
        await landing.unroute(startupSessionUrl);
      }
      assert.equal(startupAccountReads,0);
    } finally {
      await landing.unroute(accountUrl);
      await landing.setViewportSize(homeViewport);
    }
    await landing.locator('.drive-shell[data-appearance=day]').waitFor();
    assert.equal(await landing.locator('.drive-shell').evaluate(el=>getComputedStyle(el).getPropertyValue('--accent').trim()),'#26697a');
    await landing.locator('.desktop-rail .avatar').getByText('O',{exact:true}).waitFor();
    await landing.locator('#desktop-sidebar .account-menu > summary').click();
    await landing.getByRole('button',{name:'설정',exact:true}).click();
    await landing.getByRole('button',{name:'언어',exact:true}).click();
    await landing.locator('.language-settings').getByLabel('표시 언어').selectOption('en');
    await landing.getByRole('heading',{name:'Language',exact:true}).waitFor();
    assert.equal(await landing.locator('html').getAttribute('lang'),'en');
    await landing.reload();
    await landing.locator('#desktop-sidebar summary[aria-label="Account menu"]').click();
    await landing.getByRole('button',{name:'Settings',exact:true}).click();
    await landing.getByRole('button',{name:'Language',exact:true}).click();
    assert.equal(await landing.locator('.language-settings').getByLabel('Display language').inputValue(),'en');
    await landing.locator('.language-settings').getByLabel('Display language').selectOption('auto');
    await landing.getByRole('heading',{name:'언어',exact:true}).waitFor();
    assert.equal(await landing.locator('.language-settings').getByLabel('표시 언어').inputValue(),'auto');
    assert.equal(await landing.locator('html').getAttribute('lang'),'ko');
    await signInContext.close();
    const touchContext=await browser.newContext({locale:'ko-KR',viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    try {
      const loginResponse=await touchContext.request.post(origin+'/api/login',{
        headers:{Origin:origin},data:{credential:'owner'},
      });
      assert.equal(loginResponse.status(),204);
      const touchPage=await touchContext.newPage();
      await touchPage.goto(origin);
      const touchBackup=touchPage.getByRole('region',{name:'백업 알림'});
      await touchPage.getByRole('button',{name:'알림',exact:true}).tap();
      await touchBackup.waitFor();
      await touchPage.getByRole('button',{name:'메뉴 열기',exact:true}).tap();
      const drawer=touchPage.getByRole('dialog',{name:'사이드바'});
      const account=drawer.getByLabel('계정 메뉴',{exact:true});
      await account.tap();
      // Some mobile browsers blur the summary without focusing the button on a tap.
      await account.evaluate((summary:HTMLElement)=>{summary.focus();summary.blur();});
      await drawer.getByRole('button',{name:'설정',exact:true}).tap();
      await drawer.waitFor({state:'hidden'});
      await touchPage.getByRole('heading',{name:'설정',exact:true}).waitFor();
      await touchBackup.waitFor({state:'hidden'});
      await touchPage.getByRole('combobox',{name:'설정 메뉴'}).selectOption('theme');
      await touchPage.getByRole('heading',{name:'테마 설정',exact:true}).waitFor();
      await touchPage.getByRole('button',{name:'작업 공간으로 돌아가기'}).tap();
      await touchPage.getByRole('button',{name:'알림',exact:true}).tap();
      await touchBackup.waitFor();
    } finally {await touchContext.close();}
    const login = async (subject: string) => {
      const ctx = await browser.newContext({locale:'ko-KR'});
      await ctx.route(avatar, route => route.abort());
      const response = await ctx.request.post(origin + '/api/login', {
        headers: { Origin: origin },
        data: { credential: subject },
      });
      assert.equal(response.status(), 204);
      // The session cookie is real. Keep external Google scripts out of the fixture.
      await ctx.route('https://accounts.google.com/**', (route) =>
        route.abort(),
      );
      const p = await ctx.newPage();
      p.setDefaultTimeout(8000);
      if (subject === 'owner') await p.clock.install();
      await p.goto(origin);
      return p;
    };
    // Keep the approval screen covered with a legacy pending account.
    // New sign-ins start active and without a team.
    await db.query(`INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd)
      VALUES('https://accounts.google.com','editor','editor@example.invalid','pending','viewer')`);
    const owner = await login('owner'),
      editor = await login('editor');
    const approval = editor.getByRole('region',{name:'관리자 승인 대기'});
    await approval.waitFor();
    assert.match(await editor.locator('.approval-shell').evaluate(el=>getComputedStyle(el).backgroundImage),/workspace-ink-approval/);
    const viewport = editor.viewportSize()!;
    assert.ok((await editor.locator('.approval-shell').boundingBox())!.height>=viewport.height);
    assert.equal(await editor.locator('#desktop-sidebar').count(),0);
    await editor.setViewportSize({width:390,height:844});
    assert.ok(await approval.isVisible());
    const statusButton=approval.getByRole('button',{name:'승인 상태 확인'});
    await statusButton.click();
    await approval.getByText(/아직 관리자 승인 대기 중입니다/).waitFor();
    async function approvalContrast() {
      const colors=await editor.locator('.approval-shell .approval-masthead-actions button, .approval-check button, .approval-check p[role="status"]').evaluateAll(elements=>elements.map(el=>{
        const style=getComputedStyle(el);return [style.color,style.backgroundColor];
      }));
      function luminance(rgb:string) {
        const isSrgb=rgb.startsWith('color(srgb');
        const channels=rgb.match(/[\d.]+/g)!.slice(0,3).map(Number).map(value=>{
          const s=isSrgb?value:value/255;return s<=.04045?s/12.92:((s+.055)/1.055)**2.4;
        });
        return channels[0]*.2126+channels[1]*.7152+channels[2]*.0722;
      }
      const ratios=colors.map(([foreground,background])=>{const a=luminance(foreground),b=luminance(background);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)});
      assert.equal(ratios.length,4);assert.ok(ratios.every(ratio=>ratio>=4.5),JSON.stringify({colors,ratios}));
    }
    await approvalContrast();
    await editor.getByRole('button',{name:'주간 테마로 전환'}).click();
    await editor.locator('.approval-shell[data-appearance="day"]').waitFor();
    await approvalContrast();
    await editor.getByRole('button',{name:'야간 테마로 전환'}).click();
    await editor.locator('.approval-shell[data-appearance="night"]').waitFor();
    function languagePickerStyle(el: Element) {
      const style=getComputedStyle(el), option=getComputedStyle(el.querySelector('option')!);
      return {appearance:style.appearance,radius:style.borderRadius,font:style.fontSize,padding:style.padding,
        optionRadius:option.borderRadius,optionPadding:option.padding};
    }
    const approvalLanguageStyle=await editor.locator('.language-selector').evaluate(languagePickerStyle);
    await editor.getByRole('combobox',{name:'표시 언어'}).selectOption('en');
    await editor.getByRole('heading',{name:'Awaiting administrator approval'}).waitFor();
    await editor.getByRole('button',{name:'Check approval status'}).click();
    await editor.getByText(/Still awaiting administrator approval/).waitFor();
    await editor.getByRole('combobox',{name:'Display language'}).selectOption('ko');
    await approval.waitFor();


    const meUrl=origin+'/api/me';
    await editor.route(meUrl,route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'fixture unavailable'})}));
    await statusButton.click();
    await approval.getByText(/승인 상태를 확인하지 못했습니다/).waitFor();
    await editor.unroute(meUrl);
    await editor.setViewportSize(viewport);
    const pendingOAuth=await editor.context().newPage();
    const callback='https://chatgpt.com/connector_platform_oauth_redirect';
    await pendingOAuth.route(callback+'?*',route=>route.fulfill({contentType:'text/plain',body:'connection denied fixture'}));
    const pendingState=randomUUID();
    const params=new URLSearchParams({cibo_oauth:'1',client_id:'cibo-chatgpt',redirect_uri:callback,
      response_type:'code',state:pendingState,code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(randomBytes(32)).digest('base64url'),scope:'documents:read',resource:origin+'/api/mcp'});
    await pendingOAuth.goto(origin+'/#'+params);
    await pendingOAuth.getByRole('button',{name:'연결 요청 거부',exact:true}).click();
    await pendingOAuth.waitForURL(url=>url.origin==='https://chatgpt.com'&&url.searchParams.get('error')==='access_denied'&&url.searchParams.get('state')===pendingState);
    await pendingOAuth.close();

    const button = (p: Page, name: string) =>
      p.getByRole('button', { name, exact: true });
    async function openKnowledge(p:Page) {
      await p.goto(origin+'/?view=evidence');
      await p.getByRole('region',{name:'지식 검색'}).waitFor();
    }
    async function openTeamDrive(page: Page) {
      await page.locator('.drive-overview-open').filter({hasText:/^OCI$/}).click();
    }
    async function setting(page: Page,name: string) {
      const menu=page.getByRole('navigation',{name:/^(설정 메뉴|Settings menu)$/});
      if (!await menu.isVisible()) {
        await page.locator('#desktop-sidebar summary:is([aria-label="계정 메뉴"],[aria-label="Account menu"])').click();
        await page.getByRole('button',{name:/^(설정|Settings)$/}).click();
      }
      await menu.getByRole('button',{name,exact:true}).click();
    }
    const backupToast = owner.getByRole('region',{name:'백업 알림',exact:true});
    await button(owner,'알림').click();
    await backupToast.getByRole('alert').waitFor();
    assert.equal(await editor.getByRole('region',{name:'백업 알림',exact:true}).count(),0);
    await backupToast.getByRole('button',{name:'확인',exact:true}).click();
    await backupToast.waitFor({state:'hidden'});
    await Promise.all([
      owner.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/backup'),
      owner.reload(),
    ]);
    assert.equal(await backupToast.count(),0);
    const newRun = new Date(backupBaseline + 60_000).toISOString();
    async function reportBackup(outcome: 'running'|'failed'|'success', startedAt: string) {
      await writeFile(backupStatusFile, JSON.stringify({startedAt,outcome}));
      await Promise.all([
        owner.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/backup' && response.request().method() === 'GET'),
        owner.clock.fastForward(61_000),
      ]);
    }
    await reportBackup('running',newRun);
    await reportBackup('failed',newRun);
    await button(owner,'알림').click();
    await backupToast.getByRole('alert').waitFor();
    await backupToast.getByRole('button',{name:'확인',exact:true}).click();
    await reportBackup('failed',newRun);
    await backupToast.waitFor({state:'hidden'});
    await reportBackup('success',new Date(backupBaseline + 120_000).toISOString());
    await reportBackup('failed',new Date(backupBaseline + 180_000).toISOString());
    await backupToast.getByRole('button',{name:'백업 및 복구',exact:true}).click();
    await backupToast.waitFor({state:'hidden'});
    const autoBackup = owner.getByRole('switch',{name:'자동 백업 사용'});
    await autoBackup.waitFor();
    const originalViewport = owner.viewportSize();
    await owner.setViewportSize({width:420,height:800});
    const settingsPicker = owner.getByRole('combobox',{name:'설정 메뉴'});
    assert.equal(await settingsPicker.inputValue(),'backup');
    assert.ok((await owner.locator('.settings-content').boundingBox())!.y < 235);
    await settingsPicker.selectOption('language');
    await owner.getByLabel('표시 언어',{exact:true}).waitFor();
    await settingsPicker.selectOption('backup');
    await autoBackup.waitFor();
    const switchLayout = await autoBackup.evaluate(input=>{
      const row=input.closest('.setting-switch-row')!;
      const description=row.querySelector('small')!;
      return {
        end:Math.abs(row.getBoundingClientRect().right-input.getBoundingClientRect().right),
        separated:description.getBoundingClientRect().right<input.getBoundingClientRect().left,
        described:input.getAttribute('aria-describedby')===description.id,
      };
    });
    assert.ok(switchLayout.end<=1 && switchLayout.separated && switchLayout.described);
    if (originalViewport) await owner.setViewportSize(originalViewport);
    await autoBackup.check();
    await owner.getByLabel('주기', { exact: true }).selectOption('weekly');
    await owner.getByLabel('요일', { exact: true }).selectOption('3');
    await owner.getByLabel('실행 시각 (한국 시간)').fill('04:15');
    const retention = owner.getByLabel('암호화 백업 보관 일수');
    assert.equal(await retention.inputValue(), '14');
    await retention.fill('7');
    await button(owner, '일정 저장').click();
    await owner.getByText('백업 일정을 저장했습니다.').waitFor();
    const backupUrl = origin + '/api/admin/backup';
    const persisted = (await (await owner.request.get(backupUrl)).json()).settings;
    assert.deepEqual([persisted.enabled, persisted.frequency, persisted.weekday, persisted.time],
      [true, 'weekly', 3, '04:15']);
    assert.equal(persisted.retentionDays, 7);
    for (const invalid of [0, 366, 1.5, null]) {
      assert.equal((await owner.request.post(backupUrl, { headers: { Origin: origin },
        data: { ...persisted, retentionDays: invalid } })).status(), 400);
    }
    const deletion = { name: archiveName, confirmation: archiveName };
    for (const invalid of [{...deletion, confirmation: ''}, { name: '../policy.json', confirmation: '../policy.json' }]) {
      assert.equal((await owner.request.post(backupUrl + '/delete', { headers: { Origin: origin }, data: invalid })).status(), 400);
    }
    await button(owner, archiveName + ' 삭제').click();
    assert.equal(await button(owner, '사본 영구 삭제').isEnabled(), false);
    await owner.getByLabel('확인할 백업 파일명').fill(archiveName);
    await button(owner, '사본 영구 삭제').click();
    await owner.getByText('서버에 백업 사본 삭제를 요청했습니다.').waitFor();
    assert.ok((await stat(join(backupDirectory, 'delete-' + archiveName))).isFile());
    await button(owner, '지금 백업').click();
    await owner.getByText('서버에 백업을 요청했습니다.').waitFor();
    assert.ok((await stat(join(backupDirectory, 'requested'))).isFile());
    assert.equal((await editor.request.get(backupUrl)).status(), 403);
    await setting(owner,'멤버 관리');
    const pendingRow = owner.getByRole('row').filter({hasText:'editor@example.invalid'}).first();
    await pendingRow.waitFor();
    await owner.setViewportSize({width:320,height:760});
    const tableViewport=owner.locator('.member-split > .account-list-scroll');
    assert.ok(await tableViewport.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    assert.ok(await pendingRow.evaluate(row=>{
      const bounds=row.getBoundingClientRect();
      return [...row.querySelectorAll('button')].every(b=>!b.offsetWidth||b.getBoundingClientRect().bottom<=bounds.bottom+1);
    }));
    if (originalViewport) await owner.setViewportSize(originalViewport);
    const form = owner.getByRole('dialog', {name:'사용자 권한 편집',exact:true})
      .filter({hasText:'editor@example.invalid'}).locator('form');
    async function openAccessEditor() {
      const edit = button(owner,'editor@example.invalid 권한 편집');
      if (!await form.isVisible()) await edit.click();
      await form.waitFor();
    }
    const session=(page:Page)=>async(path:string,data?:object)=>{
      const url=origin+'/api/'+path;
      const response=data?await page.request.post(url,{headers:{Origin:origin},data}):await page.request.get(url);
      return {status:response.status(),json:()=>response.json()};
    };
    async function setAccess(status: string, access: boolean, role = 'editor') {
      let account=await (await session(editor)('me')).json();
      const joining=access&&account.status==='active'&&!account.space_id;
      if(joining){
        await joinTeam(session(owner),session(editor),account.id);
        account=await (await session(editor)('me')).json();
        assert.equal(account.space_id,1,'the accepted team is now active');
        await Promise.all([
          owner.waitForResponse(r=>r.url()===accountUrl&&r.request().method()==='GET'),
          owner.locator('.account-settings').getByRole('button',{name:'새로고침',exact:true}).click(),
        ]);
        const joinedRow=owner.getByRole('row').filter({hasText:'editor@example.invalid'});
        // Account list detail columns can be hidden. Wait for the refreshed
        // membership, then check the actual controls in the open dialog.
        await joinedRow.getByText('드라이브별 권한 적용',{exact:true}).waitFor({state:'attached'});
      }
      await openAccessEditor();
      const teamAccess=form.getByLabel('팀 공간 접근',{exact:true});
      if(joining){
        assert.ok(await teamAccess.isEnabled() && await teamAccess.isChecked());
        const rights=form.locator('.permissions-matrix').getByRole('checkbox');
        await rights.first().waitFor();
        assert.deepEqual(await rights.evaluateAll(nodes=>nodes.filter(el=>(el as HTMLInputElement).checked)
          .map(el=>el.getAttribute('aria-label'))),[]);
      }
      await form.getByLabel('상태').selectOption(status);
      await form.getByLabel('계정 기본 역할').selectOption(role);
      await form.getByLabel('팀 공간 역할',{exact:true}).selectOption(role);
      if(!account.space_id) {
        assert.ok(await teamAccess.isDisabled());
        assert.equal(await teamAccess.isChecked(),false);
        assert.equal(access,false);
      } else await teamAccess.setChecked(access);
      if (access) {
        const permissions=form.locator('.account-drive-permissions');
        const roots=permissions.locator('tbody tr');
        assert.ok(await roots.count()>0);
        for (const root of await roots.all()) {
          const controls=root.getByRole('checkbox');
          await controls.nth(0).check();
          for (const index of [1,2,3]) await controls.nth(index).setChecked(role!=='viewer');
        }
      }
      const [response] = await Promise.all([
        owner.waitForResponse(
          (r) =>
            r.url().includes('/api/admin/accounts/') &&
            r.request().method() === 'POST',
        ),
        form.getByRole('button', { name: '저장' }).click(),
      ]);
      assert.equal(response.status(), 204);
      await form.waitFor({state:'hidden'});
    }
    await setAccess('active', false);
    await statusButton.click();
    await approval.waitFor({state:'hidden'});
    const gettingStarted=editor.locator('.start-panel');
    await gettingStarted.getByText('개인 공간에서 시작하기',{exact:true}).waitFor();
    assert.equal((await (await session(editor)('me')).json()).space_id,null);
    await setAccess('active', true);
    await editor.reload();
    await gettingStarted.getByText('팀과 개인 자료로 시작하기',{exact:true}).waitFor();
    await gettingStarted.getByRole('button',{name:'팀 문서',exact:true}).click();
    await gettingStarted.getByText(/볼 수 있는 팀 드라이브/).waitFor();
    assert.equal(await editor.locator('#desktop-sidebar .language-selector').count(),0);
    await setting(editor,'언어');
    await editor.locator('.language-settings').getByLabel('표시 언어').selectOption('en');
    await editor.getByRole('button',{name:'Back to workspace'}).click();
    await gettingStarted.getByText(/team drive\(s\) available below/).waitFor();
    await editor.getByRole('region',{name:'Team drives',exact:true}).waitFor();
    await gettingStarted.getByRole('button',{name:'How to connect'}).click();
    await editor.getByRole('heading',{name:'Install and connect the ChatGPT plugin'}).waitFor();
    await editor.getByText('Test a ZIP on desktop',{exact:true}).click();
    await editor.getByRole('link',{name:/Desktop test ZIP/}).waitFor();
    await editor.getByRole('button',{name:'Back to workspace'}).click();
    await setting(editor,'Language');
    await editor.locator('.language-settings').getByLabel('Display language').selectOption('ko');
    await editor.getByRole('button',{name:'작업 공간으로 돌아가기'}).click();
    const toggle=gettingStarted.locator('.start-toggle');
    await toggle.click();
    await editor.reload();
    await gettingStarted.locator('.start-toggle[aria-expanded=false]').waitFor();
    await toggle.click();
    await gettingStarted.getByRole('button',{name:'연결 방법 보기'}).click();
    await editor.getByText('다른 AI 앱 또는 직접 MCP 연결 설정',{exact:true}).click();
    await editor.getByLabel('연결할 앱').selectOption('cibo-chatgpt');
    assert.equal(await editor.getByLabel('연결할 앱').locator('option[value="cibo-knowledge"]').count(),0);
    await editor.locator('.connection-field-list').getByText(origin+'/api/mcp',{exact:true}).waitFor();
    await editor.getByRole('button',{name:'작업 공간으로 돌아가기'}).click();
    await toggle.click();
    await editor.reload();await editor.locator('.drive-overview').waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    assert.equal((await (await editor.request.get(origin+'/api/me')).json()).onboarding_pending,false);

    await setting(owner,'자료 유형');
    await button(owner,'자료 유형 추가').click();
    await owner.getByLabel('유형명').fill('교육 운영안');
    await owner.getByLabel('설명',{exact:true}).fill('교육 서비스 운영 문서');
    await owner.getByLabel('분류 단어 (한 줄에 하나, 최대 30개)').fill('교육 운영');
    await owner.getByRole('dialog').getByRole('button',{name:'자료 유형 추가',exact:true}).click();
    await owner.getByText('자료 유형을 저장했습니다.').waitFor();
    await button(owner,'교육 운영안 편집').waitFor();
    const filterPage = await editor.context().newPage();
    await filterPage.goto(origin);
    await openKnowledge(filterPage);
    const knowledgeTypes = filterPage.getByRole('listbox',{name:'검색 자료 유형'});
    const knowledgeFilters = filterPage.getByRole('region',{name:'지식 검색'})
      .getByRole('button',{name:/^자료 유형/});
    assert.equal(await knowledgeTypes.isVisible(),false);
    await knowledgeFilters.press('ArrowDown');
    await knowledgeTypes.getByRole('option',{name:'교육 운영안',exact:true}).waitFor();
    await filterPage.waitForFunction(()=>document.activeElement?.matches('.evidence-type-menu [aria-selected="true"]'));
    await filterPage.keyboard.press('End');
    await filterPage.waitForFunction(()=>document.activeElement?.matches('.evidence-type-menu [role="option"]:last-child'));
    await knowledgeTypes.getByRole('option').last().press('Escape');
    await knowledgeTypes.waitFor({state:'hidden'});
    assert.ok(await knowledgeFilters.evaluate(element=>document.activeElement===element));
    await knowledgeFilters.click();
    await knowledgeTypes.getByRole('option',{name:'교육 운영안',exact:true}).click();
    assert.equal(await knowledgeFilters.getAttribute('aria-expanded'),'false');
    await button(owner,'교육 운영안 편집').click();
    await owner.getByLabel('자동 분류에 사용').uncheck();
    await owner.getByRole('dialog').getByRole('button',{name:'변경사항 저장',exact:true}).click();
    await owner.getByText('자료 유형을 저장했습니다.').waitFor();
    const activeType = await owner.request.post(origin+'/api/admin/document-types',{
      headers:{Origin:origin},
      data:{name:'지식 검색 시험 유형',description:'활성 유형 필터 검증',terms:[],active:true},
    });
    assert.equal(activeType.status(),201);
    await filterPage.reload();
    await openKnowledge(filterPage);
    await knowledgeFilters.click();
    assert.equal(await knowledgeTypes.getByRole('option',{name:'교육 운영안',exact:true}).count(),0);
    await knowledgeTypes.getByRole('option',{name:'지식 검색 시험 유형',exact:true}).click();
    await knowledgeFilters.click();
    assert.equal(await knowledgeTypes.getByRole('option',{name:'지식 검색 시험 유형',exact:true}).getAttribute('aria-selected'),'true');
    await knowledgeTypes.getByRole('option',{name:'모든 자료 유형',exact:true}).click();
    await button(filterPage,'드라이브').click();
    await openTeamDrive(filterPage);
    const driveTypes = filterPage.getByRole('combobox',{name:'자료 유형',exact:true});
    await button(filterPage,'검색 필터').click();
    await driveTypes.selectOption({label:'지식 검색 시험 유형'});
    assert.equal(await driveTypes.locator('option').filter({hasText:'교육 운영안'}).count(),0);
    await filterPage.close();
    await setting(owner,'멤버 관리');
    assert.equal((await editor.request.post(backupUrl + '/delete', { headers: { Origin: origin }, data: deletion })).status(), 403);
    assert.equal((await editor.request.post(backupUrl, { headers: { Origin: origin }, data: persisted })).status(), 403);
    await editor.reload();
    await openTeamDrive(editor);
    assert.equal(await button(editor,'격자 보기').getAttribute('aria-pressed'),'true');
    await editor.setViewportSize({width:1400,height:900});
    assert.equal(await editor.locator('.drive-shell .drive-masthead').count(),0);
    const rail = await editor.locator('#desktop-sidebar').boundingBox();
    assert.ok(rail && rail.y===0);
    const fileScope = editor.getByRole('combobox',{name:'파일 검색 범위'});
    await button(editor,'검색 필터').click();
    assert.equal(await fileScope.evaluate(el=>getComputedStyle(el).borderRadius),'999px');
    const folderHero = editor.locator('.folder-top.workspace-hero');
    await folderHero.getByRole('heading',{name:'팀 문서 공간',exact:true}).waitFor();
    assert.equal(await folderHero.evaluate(el=>getComputedStyle(el).borderTopWidth),'0px');
    assert.equal(await folderHero.locator('img').evaluate(el=>getComputedStyle(el).objectFit),'cover');
    const publicAbout = await editor.context().newPage();
    for (const width of [1400,390]) {
      await publicAbout.setViewportSize({width,height:850});
      await publicAbout.goto(origin+'/about.html');
      const aboutHero = publicAbout.locator('.archive-hero');
      await publicAbout.locator('.public-site:has(.archive-about)').waitFor();
      const title = aboutHero.getByRole('heading',{name:/흩어진 업무 자료를 하나로 연결하세요/});
      await title.waitFor({state: "visible"});
      const background=await publicAbout.locator('.tour.archive-about').evaluate(el=>({image:getComputedStyle(el,'::before').backgroundImage,size:getComputedStyle(el,'::before').backgroundSize,height:el.getBoundingClientRect().height}));
      assert.match(background.image,/login-ink-city/);assert.ok(background.size.includes('cover')&&background.height>=850);
      assert.ok(await publicAbout.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      const aboutLink=publicAbout.getByRole('link',{name:'서비스 이용약관',exact:true});
      const beforeHover=await aboutLink.evaluate(el=>({background:getComputedStyle(el).backgroundColor,padding:parseFloat(getComputedStyle(el).paddingInlineStart),radius:parseFloat(getComputedStyle(el).borderRadius)}));
      assert.ok(beforeHover.padding>=8&&beforeHover.radius>=6);
      await aboutLink.hover();
      await publicAbout.waitForFunction(before=>getComputedStyle(document.querySelector('.archive-navigation a[href="/terms"]')!).backgroundColor!==before,beforeHover.background);

    }
    for(const path of ['/about.html','/guide.html','/support.html','/terms.html','/privacy.html']){
      await publicAbout.setViewportSize({width:1400,height:850});await publicAbout.goto(origin+path);
      const header=publicAbout.locator('.archive-rail');await header.waitFor();
      assert.deepEqual(await header.locator('.language-selector').evaluate(languagePickerStyle),approvalLanguageStyle);
      assert.ok(await header.locator('.theme-switch').evaluate(el=>parseFloat(getComputedStyle(el).paddingInlineEnd)>=14));
      const alignment=await header.evaluate(el=>{const brand=el.querySelector('.public-brand')!.getBoundingClientRect(),nav=el.querySelector('.archive-navigation')!.getBoundingClientRect(),actions=el.querySelector('.public-header-actions')!.getBoundingClientRect();return {sameRow:Math.abs(brand.y-nav.y)<20&&Math.abs(nav.y-actions.y)<20,right:actions.right>innerWidth-60};});
      assert.ok(alignment.sameRow&&alignment.right,JSON.stringify(alignment));
      await header.getByRole('combobox',{name:'표시 언어'}).selectOption('auto');
      assert.equal(await header.getByRole('combobox',{name:'표시 언어'}).inputValue(),'auto');
    }
    await publicAbout.close();
    await button(editor,'목록 보기').click();
    await editor.reload();
    await openTeamDrive(editor);
    assert.equal(await button(editor,'목록 보기').getAttribute('aria-pressed'),'true');
    await button(editor,'격자 보기').click();
    const teamHero = editor.locator('.folder-top.workspace-hero');
    const tools = editor.locator('.drive-controls.workspace-action-bar');
    const teamHeroBounds = (await teamHero.boundingBox())!;
    const teamArt = teamHero.locator('.workspace-hero-backdrop img');
    const teamArtBefore = await teamArt.boundingBox();
    const toolsBounds = (await tools.boundingBox())!;
    assert.ok(Math.abs(toolsBounds.y - teamHeroBounds.y - teamHeroBounds.height)<=1);
    assert.ok((await editor.locator('.td-create summary').boundingBox())!.x < (await button(editor,'연결 정보').boundingBox())!.x);
    await button(editor,'연결 정보').click();
    const teamConnection = editor.getByRole('complementary',{name:'연결 정보',exact:true});
    await teamConnection.locator('dl > div').filter({hasText:'폴더 생성'}).getByText('가능',{exact:true}).waitFor();
    assert.deepEqual(await teamArt.boundingBox(),teamArtBefore);
    assert.equal(await teamHero.evaluate(element=>element.scrollTop),0);
    await teamConnection.getByRole('button',{name:'연결 정보 닫기',exact:true}).click();
    const existing = '기존 파일 ' + '내용이 긴 파일 제목을 줄바꿈으로 확인합니다 '.repeat(4).trim() + '.txt',
      renamed = '변경된 파일.txt',
      destination = '보관 폴더',
      bytes = Buffer.from('인수시험 본문과 출처');
    const upload = await editor.evaluateHandle(({name,text}) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([text],name,{type:'text/plain'}));
      return transfer;
    },{name:existing,text:bytes.toString()});
    await editor.route(url => url.pathname === '/api/files' && url.searchParams.get('name') === existing,
      route => route.fulfill({status:503,json:{message:'시험 업로드 실패'}}), {times:1});
    await editor.locator('.upload-zone').dispatchEvent('drop',{dataTransfer:upload});
    await upload.dispose();
    const uploadFailure = editor.locator('.upload-failure');
    await uploadFailure.getByRole('alert').getByText('파일 · ' + existing,{exact:true}).waitFor();
    await uploadFailure.getByText(/^대상 위치 · .+/).waitFor();
    await uploadFailure.getByRole('button',{name:'다시 시도',exact:true}).click();
    const operationToast = editor.locator('.operation-toast');
    await operationToast.getByRole('status').getByText('1개 파일을 업로드했습니다.',{exact:true}).waitFor();
    assert.equal(await operationToast.getByRole('heading').count(),0);
    await operationToast.getByRole('button',{name:'알림 닫기'}).click();
    await operationToast.getByText('1개 파일을 업로드했습니다.',{exact:true}).waitFor({state:'hidden'});
    const emptyToast = await operationToast.getByRole('status').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return {width:rect.width,height:rect.height,background:getComputedStyle(el).backgroundColor};
    });
    assert.deepEqual(emptyToast,{width:0,height:0,background:'rgba(0, 0, 0, 0)'});
    await button(editor, existing + ' 미리보기').waitFor();
    const homeSearch = await editor.context().newPage();
    await homeSearch.goto(origin);
    const homeQuery = homeSearch.getByRole('searchbox',{name:'파일 이름 또는 폴더 검색'});
    await homeQuery.fill('기존 파일');
    const homeLink = homeSearch.getByRole('link',{name:new RegExp(existing)});
    const [fileWindow] = await Promise.all([homeSearch.waitForEvent('popup'), homeLink.click()]);
    await fileWindow.getByText(bytes.toString(),{exact:true}).waitFor();
    await fileWindow.close();
    await homeSearch.close();
    await editor.setViewportSize({width:390,height:844});
    await editor.evaluate(()=>localStorage.removeItem('cibo-view'));
    await editor.reload();
    await openTeamDrive(editor);
    const mobileFilters = button(editor,'검색 필터');
    const mobileGuide = button(editor,'첫 질문');
    const mobileScope = editor.getByRole('combobox',{name:'파일 검색 범위'});
    await mobileFilters.waitFor();
    await mobileGuide.waitFor();
    assert.equal(await button(editor,'목록 보기').getAttribute('aria-pressed'),'true');
    assert.equal(await mobileFilters.getAttribute('aria-expanded'),'false');
    assert.equal(await mobileGuide.getAttribute('aria-expanded'),'false');
    assert.ok(await teamHero.getByRole('button',{name:'첫 질문',exact:true}).isVisible());
    assert.equal(await mobileScope.isVisible(),false);
    assert.equal(await editor.getByRole('searchbox',{name:'파일명 검색'}).isVisible(),true);
    const queryBox=editor.getByRole('searchbox',{name:'파일명 검색'});
    assert.ok(await queryBox.evaluate(input=>{
      const box=input.parentElement!.getBoundingClientRect(), rect=input.getBoundingClientRect();
      return rect.top>box.top && rect.bottom<box.bottom && getComputedStyle(input).borderTopWidth==='0px';
    }));
    const mobileHero = await editor.locator('.folder-top.workspace-hero').boundingBox();
    assert.ok(mobileHero && mobileHero.height<=116,JSON.stringify(mobileHero));
    for (const view of ['격자 보기','목록 보기']) {
      await button(editor,view).click();
      const title = editor.locator('.workspace .items li').getByText(existing,{exact:true});
      await title.waitFor();
      const initialFile = await title.boundingBox();
      assert.ok(initialFile && initialFile.y>=0 && initialFile.y+initialFile.height<=844,JSON.stringify(initialFile));
    }
    await mobileFilters.click();
    assert.equal(await mobileFilters.getAttribute('aria-expanded'),'true');
    await mobileScope.selectOption('space');
    await mobileFilters.click();
    assert.equal(await mobileScope.isVisible(),false);
    assert.equal(await mobileFilters.getAttribute('aria-description'),'적용된 필터 1개');
    await mobileFilters.click();
    assert.equal(await mobileScope.inputValue(),'space');
    await mobileScope.selectOption('folder');
    await mobileFilters.click();
    await mobileGuide.click();
    const mobileGuideContent = editor.getByRole('dialog',{name:'첫 질문',exact:true});
    await mobileGuideContent.getByRole('link',{name:'ChatGPT에서 연결'}).waitFor();
    assert.ok(await mobileGuideContent.evaluate(el=>el.matches(':modal')));
    await mobileGuideContent.getByRole('button',{name:'닫기',exact:true}).click();
    assert.equal(await mobileGuide.getAttribute('aria-expanded'),'false');
    assert.equal(await mobileGuideContent.getByRole('link',{name:'ChatGPT에서 연결'}).isVisible(),false);
    let previewDownloads = 0;
    const trackPreview = (request: {url(): string})=>{
      if (new URL(request.url()).pathname.endsWith('/preview')) previewDownloads++;
    };
    editor.on('request',trackPreview);
    for (const [width,view] of [[1400,'목록 보기'],[390,'목록 보기'],[390,'격자 보기']] as const) {
      await editor.setViewportSize({width,height:900});
      await button(editor,view).click();
      await button(editor,existing+' 작업').click();
      await button(editor,'상세정보').click();
      const info=editor.getByRole('complementary',{name:'선택 세부 정보'});
      await info.getByText(bytes.length+' B',{exact:true}).waitFor();
      assert.equal(await editor.locator('.workspace-reader').count(),0);
      assert.equal(await button(editor,'세부 정보').getAttribute('aria-expanded'),'true');
      await info.getByRole('button',{name:'세부 정보 닫기'}).click();
      await info.waitFor({state:'hidden'});
    }
    editor.off('request',trackPreview);
    assert.equal(previewDownloads,0);
    await editor.setViewportSize({ width: 1400, height: 900 });
    await button(editor, '목록 보기').click();
    const desktopTable = editor.getByRole('table', { name: '파일 목록' });
    await desktopTable.getByRole('button', { name: existing + ' 미리보기' }).waitFor();
    for (const name of ['이름 정렬', existing + ' 미리보기']) {
      const control = desktopTable.getByRole('button', { name, exact: true });
      assert.equal(await control.evaluate(element => getComputedStyle(element).borderTopWidth), '0px');
    }
    await desktopTable.getByRole('button', { name: '크기 정렬' }).click();
    assert.equal(await desktopTable.getByRole('columnheader', { name: /크기/ }).getAttribute('aria-sort'), 'descending');
    await desktopTable.getByRole('button', { name: '크기 정렬' }).click();
    assert.equal(await desktopTable.getByRole('columnheader', { name: /크기/ }).getAttribute('aria-sort'), 'ascending');
    const sizer = desktopTable.getByRole('separator', { name: '이름 열 너비' });
    const filterType = editor.getByRole('combobox', { name: '자료 유형', exact: true });
    await button(editor,'검색 필터').click();
    await filterType.selectOption('book');
    await desktopTable.waitFor({ state: 'hidden' });
    await filterType.selectOption('');
    await editor.waitForFunction(()=>Number(document.querySelector('[aria-label="이름 열 너비"]')?.getAttribute('aria-valuenow'))>600);
    const autoWidth=Number(await sizer.getAttribute('aria-valuenow'));
    const measuredName=()=>desktopTable.locator('th[data-column=name]').evaluate(el=>el.getBoundingClientRect().width);
    assert.ok(autoWidth>600);
    assert.ok(Math.abs((await measuredName())-autoWidth)<2);
    const metadataWidths=await desktopTable.locator('th[data-column]:not([data-column=name])').evaluateAll(cells=>cells.map(cell=>Math.round(cell.getBoundingClientRect().width)));
    assert.deepEqual(metadataWidths,[116,82,74]);
    await sizer.press('ArrowLeft');
    assert.equal(Number(await sizer.getAttribute('aria-valuenow')),autoWidth-16);
    const handle = await sizer.boundingBox();
    assert.ok(handle);
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    await editor.mouse.move(x, y);
    await editor.mouse.down();
    await editor.mouse.move(x - 32, y, { steps: 4 });
    await editor.mouse.up();
    assert.equal(Number(await sizer.getAttribute('aria-valuenow')), autoWidth-48);
    assert.ok(Math.abs((await measuredName())-(autoWidth-48))<2);
    await editor.reload();
    await openTeamDrive(editor);
    await desktopTable.locator('[aria-label="이름 열 너비"][aria-valuenow="'+(autoWidth-48)+'"]').waitFor();
    const wideMax = Number(await sizer.getAttribute('aria-valuemax'));
    await editor.setViewportSize({ width: 980, height: 844 });
    await editor.waitForFunction((max) => Number(document.querySelector(
      '[aria-label="이름 열 너비"]',
    )?.getAttribute('aria-valuemax')) < max, wideMax);
    assert.equal(await desktopTable.getAttribute('data-layout'), 'compact');
    assert.deepEqual((await desktopTable.locator('th[data-column]').allTextContents()).map(label=>label.trim()),['이름','등록일','크기','형식']);
    await desktopTable.locator('.file-table-detail').filter({ hasText: 'TXT' }).first().waitFor();
    await desktopTable.getByRole('button', { name: '크기 정렬' }).waitFor();
    await desktopTable.getByRole('button', { name: '등록일 정렬' }).waitFor();
    await editor.getByRole('combobox', { name: '정렬 기준' }).selectOption('format');
    assert.equal(await editor.getByRole('combobox', { name: '정렬 기준' }).inputValue(), 'format');
    await sizer.press('End');
    assert.ok(Math.abs(Number(await sizer.getAttribute('aria-valuenow'))-Number(await sizer.getAttribute('aria-valuemax')))<=1);
    const tableLayout = await desktopTable.evaluate((table) => {
      const scroll = table.parentElement!;
      const title = table.querySelector<HTMLElement>('.file-table-title')!;
      return {
        fits: scroll.scrollWidth <= scroll.clientWidth + 1,
        wraps: title.getBoundingClientRect().height > Number.parseFloat(getComputedStyle(title).lineHeight) * 1.5,
        name: title.textContent,
      };
    });
    assert.deepEqual(tableLayout, {fits:true, wraps:true, name:existing});
    await sizer.dblclick();
    await editor.setViewportSize({ width: 390, height: 844 });
    await desktopTable.waitFor({ state: 'hidden' });
    await button(editor, existing + ' 미리보기').waitFor();
    const mobileBar=editor.locator('.drive-shell .mobile-bar');
    await mobileBar.getByRole('button',{name:'메뉴 열기'}).waitFor();
    assert.equal(await editor.locator('.drive-shell .drive-masthead').count(),0);
    assert.equal(await editor.locator('.workspace .items:not(.grid)').evaluate(el=>getComputedStyle(el).borderStyle),'solid');
    await editor.setViewportSize({ width: 1400, height: 900 });
    await button(editor, '격자 보기').click();
    const guide=editor.getByRole('dialog',{name:'첫 질문',exact:true});
    assert.equal(await editor.getByRole('button',{name:'첫 질문',exact:true}).getAttribute('aria-expanded'),'false');
    await editor.getByRole('button',{name:'첫 질문',exact:true}).click();
    await guide.getByText('본문과 색인을 준비하고 있습니다.').waitFor();
    await extractNext(
      db,
      async (key) =>
        (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })))
          .Body as Readable,
    );
    assert.equal(
      await indexNext(db, {
        ...embeddings,
        embed: async () => {
          throw Error('Embedding HTTP 429');
        },
      }),
      true,
    );
    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,role_cd FROM user_acnt WHERE oidc_subject='owner' ON CONFLICT DO NOTHING",
    );
    await owner.reload();
    await setting(owner,'멤버 관리');
    const limitField = owner.getByLabel('파일당 업로드 한도 (MiB)');
    await owner.locator('input[type=number]:enabled').waitFor();
    assert.equal(await limitField.inputValue(),'35');
    await limitField.fill('36');
    await button(owner, '한도 저장').click();
    await owner.getByText('파일당 업로드 한도를 36 MiB로 저장했습니다.').waitFor();
    await editor.reload();
    await openTeamDrive(editor);
    await editor.getByText(/파일당 최대 약 37.75 MB/).first().waitFor({state:'attached'});
    await limitField.fill('35');
    await button(owner, '한도 저장').click();
    await owner.getByText('파일당 업로드 한도를 35 MiB로 저장했습니다.').waitFor();
    await setting(owner,'RAG 색인');
    const systemScope = button(owner,'시스템 색인');
    assert.equal(await systemScope.count(),0);
    await editor.getByRole('button',{name:'첫 질문',exact:true}).click();
    await guide.getByText('문서 처리가 실패했습니다. 관리자에게 재처리를 요청하세요.').waitFor();
    await owner.getByText('Embedding HTTP 429', { exact: true }).waitFor();
    await db.query("UPDATE doc_artcl_txt SET idx_fail_rsn='Embedding HTTP 401' WHERE idx_fail_rsn='Embedding HTTP 429'");
    await button(owner,'새로고침').click();
    await owner.getByText('임베딩 API 인증 실패 (401)',{exact:true}).waitFor();
    await owner.getByRole('button',{name:'AI 모델 설정 열기'}).click();
    await owner.getByText('임베딩 모델',{exact:true}).first().waitFor();
    await owner.getByRole('navigation',{name:'설정 메뉴'}).getByRole('button',{name:'RAG 색인'}).click();
    await button(owner, existing + ' 재시도').click();
    await owner.getByText(/재시도를 대기열에 등록했습니다/).waitFor();
    await owner.getByText(/임베딩 대기 또는 처리 중/).waitFor();
    assert.equal(await indexNext(db, embeddings), true);
    await button(owner, '새로고침').click();
    await owner.getByText(/색인 완료/).waitFor();
    await owner.getByRole('region',{name:'전체 문서 색인 상태'}).getByText('완료',{exact:true}).waitFor();
    await setting(owner,'토큰 및 비용');
    await owner.getByRole('region',{name:'용도별 토큰'}).getByText('문서 색인 임베딩',{exact:true}).waitFor();
    await owner.getByRole('region',{name:'용도별 추정 비용 (USD)'}).getByText('문서 색인 임베딩',{exact:true}).waitFor();
    const modelFilter=owner.getByLabel('모델 필터');
    await modelFilter.locator('option').nth(1).waitFor({state:'attached'});
    await modelFilter.selectOption({index:1});
    assert.ok(await modelFilter.inputValue());
    await editor.reload();
    await openTeamDrive(editor);
    await editor.getByRole('button',{name:'첫 질문',exact:true}).click();
    await guide.getByText('질문 가능',{exact:true}).waitFor();
    assert.match((await guide.innerText()),/파일 ID .*핵심 세 가지/);
    const ask = guide.getByRole('link',{name:'질문 복사하고 ChatGPT 열기'});
    const pluginPage = 'https://chatgpt.com/plugins';
    assert.equal(await ask.getAttribute('href'),pluginPage);
    const ctx=editor.context();
    await ctx.grantPermissions(['clipboard-read','clipboard-write'],{origin});
    await ctx.route(pluginPage,route=>route.fulfill({contentType:'text/plain',body:'ChatGPT plugin fixture'}));
    const opened = ctx.waitForEvent('page');
    await ask.click();
    const newTab=await opened;
    await newTab.waitForURL(pluginPage);
    await newTab.close();
    await editor.bringToFront();
    await guide.getByRole('button',{name:'복사됨'}).waitFor();
    await guide.getByRole('button',{name:'닫기',exact:true}).click();
    assert.match(await editor.evaluate(()=>navigator.clipboard.readText()),/파일 ID [\da-f-]{36}인 문서/);
    await ctx.unroute(pluginPage);
    await setting(owner,'멤버 관리');
    await editor.locator('.td-create summary').click();
    await button(editor, '새 폴더').click();
    await editor.getByLabel('폴더 이름').fill(destination);
    await button(editor, '만들기').click();
    // Changing the inspected entry must remove its folder-specific history and permission sections.
    for (const view of ['목록 보기','격자 보기']) {
      await button(editor,view).click();
      for (const [name, folder] of [[destination,true],[existing,false],[destination,true],[existing,false]] as const) {
        await button(editor,name+' 작업').click();
        await button(editor,'상세정보').click();
        const details = editor.getByRole('complementary',{name:'선택 세부 정보'});
        await details.getByRole('heading',{name,exact:true}).waitFor();
        assert.equal(await details.locator('.ai-history').count(),folder ? 1 : 0);
        assert.equal(await details.locator('.ai-folder').count(),folder ? 1 : 0);
      }
      await button(editor,'세부 정보 닫기').click();
    }
    const folderSearch = await editor.context().newPage();
    await folderSearch.goto(origin);
    await folderSearch.getByRole('searchbox',{name:'파일 이름 또는 폴더 검색'}).fill(destination);
    await folderSearch.getByRole('button',{name:new RegExp(destination)}).click();
    await folderSearch.getByRole('heading',{name:destination,level:1,exact:true}).waitFor();
    const emptyFolder = folderSearch.locator('.empty-team-folder');
    await emptyFolder.getByRole('button',{name:'파일 업로드',exact:true}).waitFor();
    await emptyFolder.getByRole('button',{name:'외부 저장소 연결',exact:true}).click();
    const availability = folderSearch.getByRole('dialog',{name:'외부 저장소 연결',exact:true});
    const providers=availability.getByRole('group',{name:'저장소 선택'});
    for (const provider of ['GitLab','GitHub']) assert.ok(await providers.getByRole('button',{name:new RegExp(provider)}).isDisabled());
    assert.equal(await availability.getByRole('button',{name:'다음',exact:true}).count(),0);
    await folderSearch.route('**/api/personal-svn',route=>route.fulfill({json:{configured:true,connections:[{id:'qa',address:'https://example.test/svn/project',username:'reader'}]}}));
    await folderSearch.route('**/api/personal-svn/qa/directories?*',route=>route.fulfill({json:{directories:['trunk']}}));
    await providers.getByRole('button',{name:/SVN/}).click();
    await availability.getByRole('group',{name:'리포지토리 선택'}).getByRole('button',{name:/project/}).click();
    await availability.getByRole('heading',{name:'동기화 폴더 선택'}).waitFor();
    const pickerHeight=await availability.evaluate(el=>el.getBoundingClientRect().height);
    await availability.getByRole('button',{name:'trunk',exact:true}).click();
    await availability.getByRole('button',{name:'다음',exact:true}).click();
    await availability.getByRole('group',{name:/SVN → 팀 드라이브/}).getByLabel('생성',{exact:true}).check();
    assert.equal(await availability.getByRole('group',{name:/SVN → 팀 드라이브/}).getByLabel('삭제',{exact:true}).isChecked(),false);
    assert.equal(await availability.evaluate(el=>el.getBoundingClientRect().height),pickerHeight);
    await availability.getByRole('button',{name:'닫기',exact:true}).click();
    const folderArt = folderSearch.locator('.folder-top.workspace-hero [data-scene="drive"] img');
    await folderArt.waitFor({state:'visible'});
    const artSource = await folderArt.getAttribute('src');
    await folderSearch.getByRole('button',{name:destination+' 경로 메뉴'}).click();
    await folderSearch.getByRole('group',{name:'폴더 경로 선택'}).getByRole('button',{name:'팀 문서 공간',exact:true}).click();
    await folderSearch.getByRole('heading',{name:'팀 문서 공간',level:1,exact:true}).waitFor();
    await folderArt.waitFor({state:'visible'});
    assert.equal(await folderArt.getAttribute('src'),artSource);
    await folderSearch.close();
    for (const width of [390,1400]) {
      await editor.setViewportSize({width,height:900});
      const folderCard = editor.locator('.workspace .grid li').filter({hasText:destination});
      const gridIcon = folderCard.locator('.file-icon.folder .cover-glyph svg');
      assert.ok((await gridIcon.boundingBox())!.width>=64);
      await button(editor,'목록 보기').click();
      const listIcon=width===390
        ? editor.locator('.workspace .items:not(.grid) li').filter({hasText:destination}).locator('.file-icon.folder > svg')
        : editor.getByRole('row').filter({hasText:destination}).locator('.file-table-thumb svg');
      assert.ok((await listIcon.boundingBox())!.width>=27);
      await button(editor,'격자 보기').click();
    }
    await setting(editor,'AI Agent 연결');
    const connectLink = editor.getByRole('link', { name: 'ChatGPT에서 연결' });
    const { packageVersion } = JSON.parse(
      await readFile(new URL('../../web/src/shared/config/chatgpt-plugin.json', import.meta.url), 'utf8'),
    );
    const desktopGuide = editor.locator('.mcp-connections details').filter({
      has: editor.locator('a[download][href$=".zip"]'),
    });
    const pluginZip = desktopGuide.locator('a[download][href$=".zip"]');
    await desktopGuide.waitFor();
    assert.equal(await pluginZip.count(), 1);
    assert.equal(await pluginZip.isVisible(), false);
    await desktopGuide.getByText('데스크톱에서 ZIP으로 시험하기', { exact: true }).click();
    await desktopGuide.getByRole('link', { name: '데스크톱 시험용 ZIP · ' + packageVersion, exact: true }).waitFor();
    const zipPath = '/downloads/cibo-drive-' + packageVersion + '.zip';
    assert.equal(await pluginZip.getAttribute('href'), zipPath);
    const download = await editor.request.get(origin + zipPath);
    assert.equal(download.status(), 200);
    assert.deepEqual(await download.body(), await readFile(new URL('../../web/public' + zipPath, import.meta.url)));
    await desktopGuide.getByText('플러그인 → 추가 → 플러그인 압축 파일 업로드',{exact:true}).waitFor();
    assert.equal(await button(editor,'등록 명령 복사').isVisible(),false);
    await editor.getByText('Codex CLI 연결 (선택)',{exact:true}).click();

    assert.equal(
      await connectLink.getAttribute('href'),
      'https://chatgpt.com/plugins',
    );
    assert.equal(await connectLink.getAttribute('target'), '_blank');

    await editor
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await button(editor, '등록 명령 복사').click();
    await editor
      .getByRole('status')
      .getByText('Codex 등록 명령을 복사했습니다.')
      .waitFor();
    assert.equal(
      await editor.evaluate(() => navigator.clipboard.readText()),
      `codex mcp add cibo-drive-oauth --url '${origin}/api/mcp' --oauth-client-id cibo-codex`,
    );
    await editor.getByText('수동 토큰으로 연결', { exact: true }).click();
    await editor.getByLabel('연결 이름').fill('인수시험');
    await button(editor, '읽기 전용 토큰 발급').click();
    const token = await editor.getByLabel(/발급된 토큰/).inputValue();
    const mcp = new Client({ name: 'acceptance-client', version: '1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          if (response.status === 403)
            assert.equal(await response.clone().text(), 'Forbidden');
          return response;
        },
      }),
    );
    t.after(() => mcp.close());
    const icon = mcp.getServerVersion()?.icons?.[0];
    assert.equal(icon?.src, origin + '/icon.png');
    const image = await fetch(icon.src);
    assert.equal(image.status, 200);
    assert.match(image.headers.get('content-type') ?? '', /^image\/png/);
    const png = Buffer.from(await image.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 256);
    assert.equal(png.readUInt32BE(20), 256);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      mcp.callTool({ name, arguments: args });
    const read = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await call(name, args);
      assert.ok(!result.isError);
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    const original = (await read('search_files', { query: existing }))
      .entries[0];
    const id = original.id,
      meta = await read('get_file_metadata', { fileId: id });
    const root = (await read('list_folder')).entries;
    const folderId = root.find(
      (i: { name: string }) => i.name === destination,
    ).id;
    const question = { question: '인수시험에서 무엇을 확인하나요?' };
    const search = () => read('search_passages', question);
    const initial = await search();
    assert.equal(initial.results.length, 1);
    const [hit] = initial.results;
    assert.equal(hit.fileId, id);
    assert.equal(hit.name, existing);
    assert.deepEqual(
      [hit.unit, hit.start, hit.end, hit.text],
      ['line', 1, 1, bytes.toString()],
    );
    assert.equal(hit.downloadUrl, meta.downloadUrl);
    const link = hit.downloadUrl,
      preview = link + '/preview',
      text = link + '/text';
    const get = (url: string, range = false) =>
      editor.request.get(url, { headers: range ? { Range: 'bytes=0-2' } : {} });
    async function indexState() {
      return (
        await db.query(
          `SELECT t.idx_stts_cd, t.idx_mdl_nm, t.srch_sctn_list, i.sctn_sn, i.emb_vctr
         FROM doc_artcl_txt t JOIN doc_sctn_idx i USING (artcl_idntfr)
         WHERE t.artcl_idntfr=$1 ORDER BY i.sctn_sn`,
          [id],
        )
      ).rows;
    }
    const indexed = await indexState();
    assert.equal(indexed.length, 1);
    assert.equal(indexed[0].idx_stts_cd, 'ready');
    assert.equal(indexed[0].idx_mdl_nm, embeddings.model);
    assert.ok(indexed[0].emb_vctr.length > 0);
    async function accessible(expectedName = renamed) {
      const { results } = await search();
      assert.equal(results.length, 1);
      assert.deepEqual(
        [
          results[0].fileId,
          results[0].name,
          results[0].text,
          results[0].downloadUrl,
        ],
        [id, expectedName, bytes.toString(), link],
      );
      assert.equal(results[0].previewUrl, hit.previewUrl);
      const cited = await editor.context().newPage();
      try {
        await cited.goto(hit.previewUrl);
        await cited
          .getByRole('dialog', { name: expectedName })
          .locator('mark')
          .getByText(bytes.toString(), { exact: true })
          .waitFor();
      } finally {
        await cited.close();
      }
      const original = await get(link);
      assert.equal(original.status(), 200);
      assert.deepEqual(await original.body(), bytes);
      assert.equal((await get(preview, true)).status(), 206);
      const viaWeb = await (await get(text)).json();
      assert.deepEqual(viaWeb.segments, [
        { start: 1, end: 1, unit: 'line', text: bytes.toString() },
      ]);
      assert.deepEqual(
        (await read('read_file_text', { fileId: id })).segments,
        viaWeb.segments,
      );
    }
    async function blockedLinks(status: number) {
      assert.deepEqual(await indexState(), indexed);
      const denied = await editor.context().newPage();
      try {
        await denied.goto(hit.previewUrl);
        await denied
          .getByText(
            status === 404
              ? '파일을 찾을 수 없습니다.'
              : /공간 접근 권한이 필요|정지된 계정/,
          )
          .first()
          .waitFor();
        assert.equal(await denied.getByRole('dialog').count(), 0);
      } finally {
        await denied.close();
      }
      for (const response of await Promise.all([
        get(link),
        get(preview, true),
        get(text),
      ])) {
        assert.equal(response.status(), status);
        assert.equal(response.headers()['content-disposition'], undefined);
        assert.deepEqual(await response.json(), {
          error:
            status === 404
              ? '파일을 찾을 수 없습니다.'
              : '문서 공간 권한이 필요합니다.',
        });
      }
    }
    const webSearch = () =>
      editor.request.post(origin + '/api/search/passages', {
        headers: { Origin: origin },
        data: question,
      });
    async function blockedAccount() {
      assert.equal((await webSearch()).status(), 403);
      await blockedLinks(403);
      for (const [name, args] of [
        ['search_passages', question],
        ['list_folder', { folderId }],
        ['search_files', { query: renamed }],
        ['get_file_metadata', { fileId: id }],
        ['read_file_text', { fileId: id }],
      ] as const)
        await assert.rejects(call(name, args), { code: 403 });
      for (const path of [
        'folder?id=' + folderId,
        'search?q=' + encodeURIComponent(renamed),
      ])
        assert.equal((await get(origin + '/api/' + path)).status(), 403);
    }
    // Both users authorize the same OAuth client. Changing one user's grant or
    // membership must not affect the other user's live connection or source.
    async function connectChatGPT(page: Page, edit = false) {
      const verifier = randomBytes(32).toString('base64url');
      const clientId = 'cibo-chatgpt';
      const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
      const consent = await page.request.post(origin + '/api/oauth/approve', {
        headers: { Origin: origin },
        data: {
          client_id: clientId,
          redirect_uri: callback,
          response_type: 'code',
          state: randomUUID(),
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256')
            .update(verifier)
            .digest('base64url'),
          approve: true,
          ...(edit
            ? {
                scope:
                  'documents:read documents:write documents:edit documents:trash',
                approveTrash: true,
                approveWrite: true,
                approveEdit: true,
              }
            : {}),
        },
      });
      assert.equal(consent.status(), 200);
      const code = new URL((await consent.json()).redirect).searchParams.get(
        'code',
      )!;
      const exchange = await page.request.post(origin + '/api/oauth/token', {
        form: {
          grant_type: 'authorization_code',
          client_id: clientId,
          redirect_uri: callback,
          code_verifier: verifier,
          code,
        },
      });
      assert.equal(exchange.status(), 200);
      const { access_token } = await exchange.json();
      const client = new Client({ name: 'chatgpt-acceptance', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + access_token } },
        }),
      );
      t.after(() => client.close());
      return client;
    }
    const ownerAccount = await (
      await owner.request.get(origin + '/api/me')
    ).json();
    const ownerAccess = await owner.request.post(
      origin + '/api/admin/accounts/' + ownerAccount.id,
      {
        headers: { Origin: origin },
        data: { status: 'active', role: 'admin', access: true },
      },
    );
    assert.equal(ownerAccess.status(), 204);
    const ownerClient = await connectChatGPT(owner);
    const ownerSearch = () =>
      ownerClient.callTool({ name: 'search_passages', arguments: question });
    const editorClient = await connectChatGPT(editor);
    const editorSearch = () =>
      editorClient.callTool({ name: 'search_passages', arguments: question });
    async function verifyOwner() {
      const result = await ownerSearch();
      assert.equal(result.isError ?? false, false);
      assert.equal(
        (result.structuredContent as typeof initial).results[0].previewUrl,
        hit.previewUrl,
      );
      assert.equal((await owner.request.get(preview)).status(), 200);
    }
    const guideStatus=async()=> (await (await editor.request.get(origin+'/api/question-status?file='+id)).json()).connection;
    assert.equal(await guideStatus(),'approved');
    await verifyOwner();
    assert.equal(
      ((await editorSearch()).structuredContent as typeof initial).results[0]
        .fileId,
      id,
    );
    assert.equal(await guideStatus(),'verified');
    await accessible(existing);
    await button(editor, '드라이브').click();
    await openKnowledge(editor);
    const evidencePage = editor.getByRole('region', {
      name: '지식 검색',
    });
    const evidenceHero = evidencePage.locator('.evidence-workspace-bar.workspace-hero');
    await evidencePage.getByRole('heading',{name:'문서에 무엇을 물어볼까요?',exact:true}).waitFor();
    for (const width of [1400,390]) {
      await editor.setViewportSize({width,height:844});
      const image = evidenceHero.locator('img');
      await image.evaluate((element: HTMLImageElement)=>element.decode());
      assert.equal(await image.evaluate(element=>getComputedStyle(element).objectFit),'cover');
      assert.equal(await image.evaluate(element=>getComputedStyle(element.parentElement!).opacity),'1');
      assert.ok(await evidencePage.getByLabel('내 문서에 질문하기').isVisible());
      assert.equal(await evidencePage.locator('.evidence-history').isVisible(),false);
      const firstComposer=await evidencePage.locator('.evidence-composer').boundingBox();
      assert.ok(firstComposer && firstComposer.y<300);
      const inputBox=await evidencePage.locator('.evidence-input').boundingBox();
      const banner=await evidenceHero.boundingBox();
      assert.ok(inputBox && banner && Math.abs(inputBox.x+inputBox.width/2-banner.x-banner.width/2)<2);
      const keywordToggle=evidencePage.getByRole('button',{name:'키워드',exact:true});
      await keywordToggle.click();
      assert.ok(await evidencePage.getByRole('textbox',{name:'검색 핵심 키워드'}).isVisible());
      assert.equal(await evidencePage.getByRole('listbox',{name:'검색 자료 유형'}).isVisible(),false);
      await keywordToggle.click();
    }
    await editor.setViewportSize({width:1400,height:900});
    let releaseEvidence!:()=>void;
    const evidenceWaiting = new Promise<void>(resolve=>{releaseEvidence=resolve;});
    const evidenceUrl=origin+'/api/search/passages';
    await editor.route(evidenceUrl,async route=>{
      await evidenceWaiting;
      await route.continue();
    });
    await evidencePage
      .getByLabel('내 문서에 질문하기')
      .fill(question.question);
    await evidencePage
      .getByRole('button', { name: '검색', exact: true })
      .click();
    const evidenceSkeleton=evidencePage.getByRole('status',{name:'관련 문단을 찾고 있습니다…'});
    try {
      await evidenceSkeleton.locator('.skeleton-source').first().waitFor();
      assert.equal(await evidenceSkeleton.getAttribute('data-layout'),'evidence');
    } finally {releaseEvidence();}
    await evidenceSkeleton.waitFor({state:'hidden'});
    await editor.unroute(evidenceUrl);
    await evidencePage
      .getByRole('button', { name: new RegExp(existing) })
      .click();
    assert.equal(await evidencePage.locator('.evidence-history').isVisible(),true);
    const followup = await evidencePage.locator('.evidence-composer').boundingBox();
    assert.ok(followup && followup.y>500);
    await evidencePage.getByText('문서 1개 · 근거 1개',{exact:true}).waitFor();
    const cited = editor.getByRole('dialog', { name: existing });
    await cited.getByText('1줄', { exact: true }).waitFor();
    await cited.getByText(bytes.toString(), { exact: true }).waitFor();
    const translatedPage = await editor.context().newPage();
    await translatedPage.addInitScript(`
      Object.defineProperty(window,'LanguageDetector',{configurable:true,value:{
        availability:async()=>'available',
        create:async()=>({detect:async(text)=>[
          {detectedLanguage:text.includes('承認')?'ja':text.includes('복구')?'ko':'en',confidence:.99},
        ]}),
      }});
      Object.defineProperty(window,'Translator',{configurable:true,value:{
        availability:async({sourceLanguage})=>sourceLanguage==='ja'?'downloadable':'available',
        create:async({sourceLanguage,targetLanguage})=>({
          translate:async()=>sourceLanguage==='ja' && targetLanguage==='ko'?'승인 조건 번역':'복구 정책 번역',
          destroy() {},
        }),
      }});
    `);
    const originals = ['Recovery requires two approvals.','承認条件を確認します。','복구 전에 승인을 받습니다.'];
    await translatedPage.route(origin+'/api/search/passages',route=>route.fulfill({json:{
      results:originals.map((text,offset)=>({...hit,text,offset})),
    }}));
    await translatedPage.goto(origin);
    await openKnowledge(translatedPage);
    const translatedSearch = translatedPage.getByRole('region',{name:'지식 검색'});
    await translatedSearch.getByLabel('내 문서에 질문하기').fill('복구 정책을 알려줘');
    await translatedSearch.getByRole('button',{name:'검색',exact:true}).click();
    await translatedSearch.locator('.evidence-translation[lang=ko]').getByText('복구 정책 번역',{exact:true}).waitFor();
    await translatedSearch.getByRole('button',{name:'번역 보기',exact:true}).click();
    await translatedSearch.locator('.evidence-translation[lang=ko]').getByText('승인 조건 번역',{exact:true}).waitFor();
    for (const original of originals) {
      await translatedSearch.getByRole('button',{name:new RegExp(original)}).waitFor();
    }
    assert.equal(await translatedSearch.locator('.evidence-translation[lang=ko]').count(),2);
    await translatedPage.unroute(origin+'/api/search/passages');
    let releasePending!:()=>void;
    const pendingResponse = new Promise<void>(resolve=>{releasePending=resolve;});
    await translatedPage.route(origin+'/api/search/passages',async route=>{
      await pendingResponse;
      await route.fulfill({json:{results:[]}}).catch(()=>{});
    });
    const pendingQuestion = translatedSearch.getByLabel('내 문서에 질문하기');
    await pendingQuestion.fill('중단 동작 시험');
    await pendingQuestion.press('Enter');
    try {
      await translatedSearch.getByRole('button',{name:'검색 중단',exact:true}).click();
      await translatedSearch.getByText('검색을 중단했습니다.',{exact:true}).waitFor();
      assert.equal(await pendingQuestion.inputValue(),'중단 동작 시험');
    } finally { releasePending(); }
    await pendingQuestion.press('Enter');
    await translatedSearch.getByText('검색할 수 있는 문단이 없습니다.',{exact:true}).waitFor();
    assert.equal(await translatedSearch.locator('details.evidence-turn').count(),3);
    await translatedPage.close();

    await editor.locator('.workspace-reader').getByRole('button',{name:/돌아가기/}).click();
    await editor.setViewportSize({width:390,height:820});
    const followupType=evidencePage.getByRole('button',{name:'자료 유형',exact:true});
    await followupType.click();
    const mobileTypeList=evidencePage.getByRole('listbox',{name:'검색 자료 유형'});
    const [mobileMenuBox,mobileButtonBox]=await Promise.all([mobileTypeList.boundingBox(),followupType.boundingBox()]);
    assert.ok(mobileMenuBox && mobileButtonBox && mobileMenuBox.y>=0 &&
      mobileMenuBox.y+mobileMenuBox.height<mobileButtonBox.y && mobileMenuBox.x>=0 &&
      mobileMenuBox.x+mobileMenuBox.width<=390);
    await mobileTypeList.getByRole('option',{name:'모든 자료 유형',exact:true}).click();
    await editor.setViewportSize({width:1400,height:900});
    const questionInput = evidencePage.getByLabel('내 문서에 질문하기');
    await questionInput.fill('인수시험에서 확인하는 항목은 무엇인가요?');
    await evidencePage.getByRole('button', { name: '검색', exact: true }).click();
    await evidencePage.locator('details.evidence-turn').nth(1)
      .getByRole('button', { name: new RegExp(existing) }).waitFor();
    assert.equal(await evidencePage.locator('details.evidence-turn').count(), 2);
    await evidencePage.locator('details.evidence-turn').first().locator('summary').click();
    await evidencePage.locator('details.evidence-turn').first()
      .getByRole('button', { name: new RegExp(existing) }).waitFor();
    await button(editor,'드라이브').click();
    assert.equal(await editor.locator('#desktop-sidebar').getByRole('button',{name:'지식 검색',exact:true}).count(),0);
    await openTeamDrive(editor);
    await button(editor, existing + ' 작업').click();
    await button(editor,'이름 변경').click();
    await editor.getByLabel('새 이름').fill(renamed);
    await editor.getByRole('dialog').locator('footer button.primary').click();
    await button(editor, renamed + ' 미리보기').waitFor();
    assert.deepEqual(
      (await read('search_files', { query: existing })).entries,
      [],
    );
    assert.equal(
      (await read('search_files', { query: renamed })).entries[0].id,
      id,
    );
    await button(editor, '목록 보기').click();
    const targetRow = desktopTable.getByRole('row').filter({ hasText: destination });
    await desktopTable.getByRole('button', { name: renamed + ' 미리보기' }).dragTo(targetRow.getByRole('button',{name:new RegExp(destination)}).first());
    const confirmation = editor.getByRole('dialog', { name: '항목을 이동할까요?' });
    await confirmation.getByText(destination, {exact:false}).first().waitFor();
    await confirmation.getByRole('button', { name: '취소', exact: true }).click();
    await button(editor, '격자 보기').click();
    await button(editor, renamed + ' 작업').click();
    await button(editor,'폴더로 이동').click();
    await editor.getByLabel('대상 폴더').selectOption(folderId);
    await editor.getByRole('dialog').locator('footer button.primary').click();
    await button(editor, renamed + ' 미리보기').waitFor({ state: 'hidden' });
    assert.equal(
      (await read('list_folder')).entries.some(
        (e: { id: string }) => e.id === id,
      ),
      false,
    );
    assert.equal((await read('list_folder', { folderId })).entries[0].id, id);
    const after = await read('get_file_metadata', { fileId: id });
    assert.deepEqual(after.path, ['팀 문서 공간', destination, renamed]);
    assert.equal(after.downloadUrl, link);
    await editor
      .locator('.items li > button')
      .filter({ hasText: destination })
      .click();
    await button(editor, renamed + ' 미리보기').click();
    await editor
      .locator('.workspace-reader')
      .getByText(bytes.toString(), { exact: true })
      .waitFor();
    await editor.locator('.workspace-reader').getByRole('button',{name:/돌아가기/}).click();
    const recentDrive=await editor.context().newPage();
    await recentDrive.goto(origin);
    await openTeamDrive(recentDrive);
    await button(recentDrive,'최근 열어본 파일').click();
    await button(recentDrive,renamed+' 미리보기').waitFor();
    assert.equal(await recentDrive.locator('.td-create').count(),0);
    await button(recentDrive,'내 파일').click();
    await recentDrive.locator('.td-create summary').waitFor();
    await recentDrive.close();
    const recentHome=await editor.context().newPage();
    await recentHome.goto(origin);
    const recentTable=recentHome.getByRole('table',{name:'최근 문서'});
    const recentRow=recentTable.getByRole('row').filter({hasText:renamed});
    await recentRow.waitFor();
    const openRecent=recentRow.getByRole('button',{name:new RegExp(renamed)});
    await openRecent.waitFor();
    assert.match(await recentRow.innerText(),/TXT/);
    await recentRow.locator('.document-format-icon').getByText('TXT',{exact:true}).waitFor();
    assert.ok((await recentRow.innerText()).includes(destination));
    assert.equal(Math.round((await recentRow.boundingBox())!.height),56);
    const recents=recentHome.locator('.recent-document-list');
    await recents.getByRole('button',{name:'격자 보기'}).click();
    const tile=recents.locator('.file-grid-card').filter({hasText:renamed});
    await tile.locator('button').waitFor();
    const priorViewport=recentHome.viewportSize()!;
    for(const width of [1280,360,320]){
      await recentHome.setViewportSize({width,height:800});
      assert.ok(await tile.evaluate(card=>{
        const bounds=card.getBoundingClientRect();
        const footer=card.querySelector('footer')!.getBoundingClientRect();
        const label=card.querySelector('.filename')!.getBoundingClientRect();
        return card.scrollWidth<=card.clientWidth+1 && label.bottom<=footer.top+1 &&
          footer.bottom<=bounds.bottom+1 && footer.top>bounds.top+150;
      }));
    }
    await recentHome.setViewportSize(priorViewport);
    await recents.getByRole('button',{name:'목록 보기'}).click();
    await recentRow.scrollIntoViewIfNeeded();
    const recentPosition=await recentRow.evaluate(row=>row.getBoundingClientRect().top);
    await recentRow.getByRole('cell',{name:'TXT',exact:true}).click();
    const recentPreview=recentHome.getByRole('dialog',{name:renamed});
    await recentPreview.getByText(bytes.toString(),{exact:true}).waitFor();
    assert.equal(new URL(recentHome.url()).search,'');
    assert.equal(await recentHome.locator('.drive-browser-view:not([hidden])').count(),0);
    await recentPreview.getByRole('button',{name:/돌아가기/}).click();
    await recentPreview.waitFor({state:'hidden'});
    await openRecent.and(recentHome.locator(':focus')).waitFor();
    assert.equal(await recentRow.evaluate(row=>row.getBoundingClientRect().top),recentPosition);
    await openRecent.press('Enter');
    await recentPreview.getByText(bytes.toString(),{exact:true}).waitFor();
    await recentPreview.getByRole('button',{name:'폴더에서 보기',exact:true}).click();
    await recentPreview.waitFor({state:'hidden'});
    await recentHome.getByRole('heading',{name:destination,exact:true}).waitFor();
    await button(recentHome,renamed+' 미리보기').waitFor();
    await recentHome.reload();
    await openRecent.waitFor();
    await accessible();
    await button(editor, renamed + ' 작업').click();
    await button(editor,'휴지통으로 이동').click();
    await button(editor, '휴지통으로 이동').click();
    await button(editor, renamed + ' 미리보기').waitFor({ state: 'hidden' });
    await openRecent.click();
    await recentRow.getByText('삭제됨',{exact:true}).waitFor();
    assert.equal(await recentRow.getByRole('button').count(),0);
    assert.equal(await recentRow.getByRole('link').count(),0);
    assert.equal(await recentPreview.count(),0);
    await recentHome.reload();
    await recentRow.getByText('삭제됨',{exact:true}).waitFor();
    assert.equal(await recentRow.getByRole('button').count(),0);
    await recentHome.close();
    assert.deepEqual(await (await webSearch()).json(), { results: [] });
    const hidden = await call('search_passages', question);
    assert.ok(!hidden.isError);
    assert.deepEqual(hidden.content, [
      { type: 'text', text: JSON.stringify({ results: [] }) },
    ]);
    assert.deepEqual(hidden.structuredContent, { results: [] });
    await blockedLinks(404);
    assert.deepEqual((await read('list_folder', { folderId })).entries, []);
    assert.deepEqual(
      (await read('search_files', { query: renamed })).entries,
      [],
    );
    for (const name of ['get_file_metadata', 'read_file_text'])
      assert.equal((await call(name, { fileId: id })).isError, true);
    const trashNav = editor.getByRole('navigation',{name:'보조 메뉴'}).getByRole('button',{name:'휴지통',exact:true});
    await trashNav.click();
    const trashPage=editor.getByRole('region',{name:'휴지통',exact:true});
    await trashPage.getByRole('heading',{name:'휴지통',exact:true}).waitFor();
    assert.equal(await editor.getByRole('dialog',{name:'휴지통',exact:true}).count(),0);
    assert.equal(await trashNav.getAttribute('aria-current'),'page');
    assert.equal(await trashPage.getByRole('button',{name:'휴지통 비우기'}).count(),0);
    await trashPage.getByRole('button',{name:renamed+' 복원'}).click();
    await editor
      .getByRole('dialog', { name: '휴지통에서 복원' })
      .getByRole('button', { name: '복원', exact: true })
      .click();
    await trashPage.getByText('휴지통이 비어 있습니다.').waitFor();
    const toolbar=await trashPage.locator('.trash-toolbar').boundingBox();
    const hero=await trashPage.locator('.trash-heading').boundingBox();
    const empty=await trashPage.locator('.trash-empty').boundingBox();
    assert.ok(hero && toolbar && empty && toolbar.y>=hero.y+hero.height && empty.y>=toolbar.y+toolbar.height);
    await trashPage.getByRole('button',{name:'휴지통 새로고침'}).click();
    await trashPage.getByText('휴지통이 비어 있습니다.').waitFor();
    await trashPage.getByRole('button',{name:'드라이브로 돌아가기'}).click();
    await editor.getByRole('heading',{name:destination,exact:true}).waitFor();
    await accessible();
    await setAccess('active', false);
    await blockedAccount();
    await assert.rejects(editorSearch(), { code: 403 });
    await verifyOwner();
    await setAccess('active', true);
    await accessible();
    await setAccess('suspended', true);
    await blockedAccount();
    await assert.rejects(editorSearch(), { code: 403 });
    await verifyOwner();
    await setAccess('active', true);
    const editing = await connectChatGPT(editor, true);
    const editCall = async (name: string, args: Record<string, unknown>) => {
      const result = await editing.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return {...result.structuredContent,...result._meta};
    };
    assert.ok(
      !(await editorClient.listTools()).tools.some(
        (tool) => tool.name === 'rename_entry',
      ),
    );
    const rootId = (await read('list_folder')).folder.id;
    await db.query(`INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete)
      SELECT artcl_idntfr,doc_space_idntfr,'work',true,true,true FROM doc_artcl
      WHERE up_artcl_idntfr IS NULL AND doc_space_idntfr=1`);
    const container = (await editCall('create_folder', { name: '이관' })).id;
    await editCall('rename_entry', {
      id: folderId,
      expectedParent: rootId,
      expectedName: destination,
      name: '문서',
    });
    await editCall('move_entry', {
      id: folderId,
      expectedParent: rootId,
      parent: container,
    });
    await editCall('rename_entry', {
      id,
      expectedParent: folderId,
      expectedName: renamed,
      name: '개정.txt',
    });
    await editCall('move_entry', {
      id,
      expectedParent: folderId,
      parent: container,
    });
    await accessible('개정.txt');
    assert.deepEqual((await read('get_file_metadata', { fileId: id })).path, [
      '팀 문서 공간',
      '이관',
      '개정.txt',
    ]);
    while (await catalogNext(db)) {}
    const catalogUrl = origin + '/api/files/' + id + '/catalog';
    const beforeCatalog = (await (await owner.request.get(catalogUrl)).json());
    assert.ok(beforeCatalog.keywords.length);
    await db.query(`UPDATE doc_artcl_txt SET catalog_json=jsonb_set(catalog_json,'{browseTopics}',
      (catalog_json->'browseTopics') || '["같은 자료"]'::jsonb) WHERE artcl_idntfr=$1`,[id]);
    const taxonomySearch = await owner.context().newPage();
    await taxonomySearch.goto(origin);
    const heroImages = new Set<string>();
    for (const [name,scene] of [
      ['드라이브','driveHome'], ['키워드 검색','keywordArchive'], ['휴지통','trash'], ['지식 검색','netConnect'],
      ['플러그인','plugins'],
    ]) {
      if(name==='지식 검색') await openKnowledge(taxonomySearch);
      else await button(taxonomySearch,name).click();
      const art = taxonomySearch.locator(`.workspace-hero-backdrop[data-scene="${scene}"] img`);
      await art.waitFor({state:'visible'});
      const result = await art.evaluate(async (image:HTMLImageElement)=>{
        await image.decode();
        const backdrop = image.parentElement!;
        const header = backdrop.parentElement!;
        const shell = header.closest('.shell')!;
        const original = shell.getAttribute('data-appearance');
        const colors: string[] = [];
        const railColors: string[] = [];
        try {
          for (const theme of ['day','night']) {
            shell.setAttribute('data-appearance',theme);
            const sample = document.createElement('span');
            sample.style.backgroundColor = 'var(--canvas)';
            shell.append(sample);
            colors.push(getComputedStyle(sample).backgroundColor);
            sample.remove();
            railColors.push(getComputedStyle(shell.querySelector('.desktop-rail')!).backgroundColor);
          }
        } finally {
          if (original) shell.setAttribute('data-appearance',original);
          else shell.removeAttribute('data-appearance');
        }
        return {src:image.currentSrc,mask:getComputedStyle(backdrop).maskImage,colors,railColors};
      });
      assert.equal(result.mask,'none');
      assert.deepEqual(result.colors,['rgb(245, 245, 247)','rgb(0, 0, 0)']);
      assert.notEqual(result.railColors[0],result.railColors[1]);
      heroImages.add(result.src);
      const header = taxonomySearch.locator('.workspace-hero:visible');
      for (const [width,overlap] of [[1400,24],[390,16]]) {
        await taxonomySearch.setViewportSize({width,height:900});
        const layout = await header.evaluate(element=>{
          const adjacent = element.nextElementSibling as HTMLElement;
          const panel = adjacent.hidden ? adjacent.nextElementSibling! : adjacent;
          const banner = element.getBoundingClientRect();
          return {overlap:banner.bottom-panel.getBoundingClientRect().top,height:banner.height,
            fits:element.scrollWidth<=element.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth};
        });
        assert.ok(layout.fits,`${scene} header overflow at ${width}px`);
        const searchEntry = scene==='netConnect' || scene==='keywordArchive';
        // Trash has a standalone toolbar below the artwork.
        const expected = scene==='trash' ? (width===1400 ? -22 : -16)
          : searchEntry ? (width===1400 ? 38 : 30) : overlap;
        assert.ok(Math.abs(layout.overlap-expected)<(scene==='driveHome' ? 6 : 1),`${scene} at ${width}px: ${layout.overlap}px`);
        if (searchEntry || scene==='driveHome' || scene==='plugins')
          assert.ok(layout.height<=(width===1400 ? 140 : 110),`${scene} banner at ${width}px: ${layout.height}px`);
        if (scene==='keywordArchive') {
          const gap = await taxonomySearch.locator('.keyword-discovery').evaluate(panel=>
            panel.querySelector('#keyword-topic-query')!.getBoundingClientRect().top -
            panel.querySelector('h1')!.getBoundingClientRect().bottom);
          assert.ok(gap>=0 && gap<=60,`Keyword search gap at ${width}px: ${gap}px`);
        }
      }
      await taxonomySearch.setViewportSize({width:1400,height:900});
    }
    assert.equal(heroImages.size,5);
    await button(taxonomySearch,'드라이브').click();
    await openTeamDrive(taxonomySearch);
    const filenameSearch = taxonomySearch.getByRole('searchbox',{name:'파일명 검색'});
    let releaseSearch!: () => void;
    const delaySearch = new Promise<void>(resolve=>{releaseSearch=resolve;});
    const searchRoute = new RegExp('/api/search\\?');
    await taxonomySearch.route(searchRoute,async route=>{
      await delaySearch;
      await route.continue();
    });
    await filenameSearch.fill('개정');
    try {
      const loadingFiles=taxonomySearch.getByRole('status',{name:'파일을 찾고 있습니다…'});
      await loadingFiles.waitFor();
      const backgroundLayers=await loadingFiles.evaluate(element=>[
        getComputedStyle(element).backgroundColor,
        getComputedStyle(element.querySelector('.content-skeleton-layout')!).backgroundColor,
        getComputedStyle(element.querySelector('.skeleton-thumbnail')!).backgroundColor,
      ]);
      assert.deepEqual(backgroundLayers.slice(0,2),['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)']);
      assert.notEqual(backgroundLayers[2],'rgba(0, 0, 0, 0)');
    } finally { releaseSearch(); }
    const nestedHit = button(taxonomySearch,'개정.txt 미리보기');
    await nestedHit.locator('.search-entry-location').getByText('팀 문서 공간 / 이관',{exact:true}).waitFor();
    await taxonomySearch.unroute(searchRoute);
    await filenameSearch.fill('');
    await taxonomySearch.setViewportSize({width:420,height:800});
    const childFolder = taxonomySearch.getByRole('button',{name:/^이관/}).first();
    const childTitle = taxonomySearch.getByRole('heading',{name:'이관',exact:true});
    const path = taxonomySearch.getByRole('navigation',{name:'폴더 경로'});
    const childPath = path.getByRole('button',{name:'이관 경로 메뉴',exact:true});
    const folderLoading = taxonomySearch.getByRole('status',{name:'폴더를 불러오는 중…'});
    const folderUrl = (url:URL) => url.pathname==='/api/folder' && url.searchParams.get('id')===container;
    for (const fails of [true,false]) {
      let releaseFolder!:()=>void;
      const folderWaiting=new Promise<void>(resolve=>{releaseFolder=resolve;});
      await taxonomySearch.route(folderUrl,async route=>{
        await folderWaiting;
        if (fails) await route.fulfill({status:503,json:{error:'폴더 로딩 시험 오류'}});
        else await route.continue();
      });
      try {
        await childFolder.click();
        await folderLoading.waitFor();
        await childTitle.waitFor();
        assert.equal(await childPath.getAttribute('aria-current'),'page');
        assert.equal(await childPath.isEnabled(),false);
        assert.equal(await taxonomySearch.locator('.folder-heading p').isVisible(),false);
        assert.equal(await nestedHit.isVisible(),false);
      } finally {releaseFolder();}
      await folderLoading.waitFor({state:'hidden'});
      await taxonomySearch.unroute(folderUrl);
      if (fails) {
        await taxonomySearch.getByRole('alert').filter({hasText:'폴더 로딩 시험 오류'}).waitFor();
        assert.equal(await childTitle.isVisible(),false);
        await childFolder.waitFor();
        assert.equal(await childFolder.isEnabled(),true);
      } else {
        await nestedHit.waitFor();
        assert.equal(await childPath.isEnabled(),true);
      }
    }
    await taxonomySearch.setViewportSize({width:1400,height:900});
    await button(taxonomySearch,'키워드 검색').click();
    const explorer = taxonomySearch.getByRole('region',{name:'키워드 검색'});
    const chip = explorer.getByRole('button').filter({hasText:beforeCatalog.keywords[0]}).first();
    await chip.getByLabel('파일 1개').waitFor();
    await chip.click();
    assert.equal(await chip.getAttribute('aria-pressed'),'true');
    await nestedHit.waitFor();
    await taxonomySearch.getByRole('status').filter({hasText:'표시된 파일 1개'}).waitFor();
    await button(taxonomySearch,'개정.txt 작업').click();
    await button(taxonomySearch,'상세정보').click();
    await taxonomySearch.getByRole('tab',{name:'문서 노트',exact:true}).click();
    const notesPanel=taxonomySearch.getByRole('region',{name:'문서 노트'});
    await notesPanel.getByRole('button',{name:'노트 추가'}).click();
    await notesPanel.getByLabel('제목',{exact:true}).fill('편집자 소개');
    await notesPanel.getByLabel('본문',{exact:true}).fill('문서 노트 테스트 미키 할러 해리 보슈');
    await notesPanel.getByRole('button',{name:'저장',exact:true}).click();
    const noteIcon=button(taxonomySearch,'개정.txt 문서 노트 1개 열기');
    await noteIcon.waitFor();
    assert.equal(await noteIcon.innerText(),'');

    await notesPanel.getByText('문서 노트 테스트 미키 할러 해리 보슈',{exact:true}).waitFor();
    await button(taxonomySearch,'세부 정보 닫기').click();
    await noteIcon.click();
    const noteTab=taxonomySearch.getByRole('tab',{name:'문서 노트 1',exact:true});
    assert.equal(await noteTab.getAttribute('aria-selected'),'true');
    await notesPanel.getByText('문서 노트 테스트 미키 할러 해리 보슈',{exact:true}).waitFor();
    await noteTab.press('ArrowLeft');
    assert.equal(await taxonomySearch.getByRole('tab',{name:'파일 정보',exact:true}).getAttribute('aria-selected'),'true');
    await button(taxonomySearch,'세부 정보 닫기').click();


    await button(taxonomySearch,'목록 보기').click();
    const keywordTable=taxonomySearch.getByRole('table',{name:'파일 목록'});
    const keywordPick=taxonomySearch.getByRole('checkbox',{name:'개정.txt 선택',exact:true});
    await keywordTable.waitFor();
    assert.deepEqual(await keywordTable.locator('th[data-column]').evaluateAll(headers=>headers.map(h=>h.getAttribute('data-column'))),
      ['name','date','size','format']);
    await nestedHit.locator('.search-entry-location').getByText('팀 문서 공간 / 이관',{exact:true}).waitFor();
    assert.equal(await nestedHit.locator('.file-keyword').count(),0);
    await nestedHit.hover();
    assert.equal(await keywordPick.evaluate(el=>getComputedStyle(el).borderRadius),'50%');
    await keywordPick.check();
    await button(taxonomySearch,'이름 정렬').click();
    await button(taxonomySearch,'격자 보기').click();
    assert.ok(await keywordPick.isChecked());
    await button(taxonomySearch,'목록 보기').click();
    await button(taxonomySearch,'외부 공유').waitFor();
    await button(taxonomySearch,'개정.txt 작업').click();
    await button(taxonomySearch,'상세정보').click();
    const keywordInfo=taxonomySearch.getByRole('complementary',{name:'선택 세부 정보'});
    await keywordInfo.getByRole('heading',{name:'개정.txt'}).waitFor();
    await keywordInfo.scrollIntoViewIfNeeded();
    await keywordInfo.getByRole('button',{name:'세부 정보 닫기'}).click();
    await button(taxonomySearch,'목록 새로고침').click();
    await nestedHit.waitFor();
    assert.ok(await keywordPick.isChecked());
    const sharedNode = taxonomySearch.locator('button.map-pill').filter({hasText:'같은 자료'});
    await sharedNode.hover();
    assert.match(await sharedNode.getAttribute('title')??'',/함께 태깅된 문서 1개 보기/);
    await sharedNode.click();
    await taxonomySearch.getByRole('status').filter({hasText:' + 같은 자료'}).waitFor();
    assert.equal(await sharedNode.getAttribute('aria-pressed'),'true');
    assert.equal(await keywordPick.isChecked(),false);
    await taxonomySearch.setViewportSize({width:390,height:844});
    await sharedNode.scrollIntoViewIfNeeded();
    assert.ok(await sharedNode.isVisible());
    await sharedNode.click();
    assert.equal(await sharedNode.getAttribute('aria-pressed'),'false');
    assert.ok(await explorer.locator('.keyword-discovery').evaluate(element=>element.scrollWidth<=element.clientWidth+1));
    assert.ok(await taxonomySearch.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await explorer.getByRole('combobox',{name:/검색 범위/}).selectOption('space');
    await nestedHit.waitFor();
    await explorer.getByRole('button',{name:'키워드 선택 해제'}).click();
    await nestedHit.waitFor({state:'hidden'});
    const topicInput = explorer.getByRole('searchbox',{name:'키워드',exact:true});
    await topicInput.fill('합성 키워드 없음');
    await explorer.getByRole('heading',{name:'일치하는 키워드'}).waitFor();
    await topicInput.press('Enter');
    await taxonomySearch.getByRole('heading',{name:'검색 결과가 없습니다'}).waitFor();
    await topicInput.fill(beforeCatalog.keywords[0]);
    await explorer.getByRole('button',{name:'검색',exact:true}).click();
    await nestedHit.waitFor();
    await taxonomySearch.setViewportSize({width:1400,height:900});
    await button(taxonomySearch,'격자 보기').click();
    const readThumbnailStyle=()=>nestedHit.locator('.file-icon').evaluate(element=>{
      const style=getComputedStyle(element);
      return {height:style.height,aspect:style.aspectRatio,border:style.borderBottomWidth};
    });
    const keywordCardLayout=await readThumbnailStyle();
    await button(taxonomySearch,'드라이브').click();
    await openTeamDrive(taxonomySearch);
    await button(taxonomySearch,'검색 필터').click();
    await taxonomySearch.getByRole('combobox',{name:'파일 검색 범위'}).selectOption('space');
    await taxonomySearch.getByRole('textbox',{name:'핵심 키워드',exact:true}).fill(beforeCatalog.keywords[0]);
    await nestedHit.waitFor();
    assert.equal((await readThumbnailStyle()).height,'176px');
    assert.deepEqual(keywordCardLayout,await readThumbnailStyle());

    for (const [width,view] of [[1400,'목록 보기'],[390,'목록 보기'],[390,'격자 보기']] as const) {
      await taxonomySearch.setViewportSize({width,height:844});
      await button(taxonomySearch,view).click();
      const entry = button(taxonomySearch,'개정.txt 미리보기');
      const labels = entry.locator('.file-keyword');
      assert.equal(await labels.count(),0);
      assert.equal(await entry.getAttribute('aria-description'),null);
    }
    await taxonomySearch.setViewportSize({width:1400,height:900});
    await button(taxonomySearch,'목록 보기').click();
    const catalogCheckbox = taxonomySearch.getByRole('checkbox',{name:'개정.txt 선택',exact:true});
    const catalogRow = taxonomySearch.getByRole('row').filter({has:catalogCheckbox});
    const nameSort = taxonomySearch.getByRole('button',{name:'이름 정렬',exact:true});
    await nameSort.hover();
    assert.equal(await catalogCheckbox.evaluate(el=>getComputedStyle(el).opacity),'0');
    for(const control of [catalogCheckbox,taxonomySearch.getByRole('checkbox',{name:'모두 선택',exact:true})]){
      assert.deepEqual(await control.evaluate(el=>{
        const style=getComputedStyle(el);
        return [style.appearance,style.borderRadius,style.width,style.height];
      }),['none','50%','18px','18px']);
    }
    await catalogRow.hover();
    assert.equal(await catalogCheckbox.evaluate(el=>getComputedStyle(el).opacity),'1');
    const uncheckedBackground = await catalogRow.locator('td').first().evaluate(el=>getComputedStyle(el).backgroundColor);
    await catalogCheckbox.check();
    await nameSort.click();
    assert.ok(await catalogCheckbox.isChecked());
    assert.equal(await catalogRow.getAttribute('data-catalog-selected'),'true');
    assert.equal(await catalogCheckbox.evaluate(el=>getComputedStyle(el).opacity),'1');
    assert.notEqual(await catalogRow.locator('td').first().evaluate(el=>getComputedStyle(el).backgroundColor),uncheckedBackground);
    assert.ok((await catalogCheckbox.boundingBox())!.x < (await catalogRow.locator('.file-table-thumb').boundingBox())!.x);
    const actionCell = await catalogRow.locator('.file-table-actions').boundingBox();
    const rowActions = await catalogRow.locator('.file-table-actions .item-menu').boundingBox();
    assert.ok(actionCell && rowActions);
    assert.ok(Math.abs(actionCell.y+actionCell.height/2 - rowActions.y-rowActions.height/2)<2);
    await button(taxonomySearch,'격자 보기').click();
    const selectedCard = taxonomySearch.locator('.file-grid-card').filter({has:catalogCheckbox});
    assert.equal(await selectedCard.getAttribute('data-catalog-selected'),'true');
    assert.ok(await catalogCheckbox.isChecked());
    await button(taxonomySearch,'목록 보기').click();
    await button(taxonomySearch,'문서 정보·키워드 재추출').click();
    await taxonomySearch.getByText('재처리 요청 1개 · 처리할 본문 없음 0개').waitFor();
    assert.equal((await (await owner.request.get(catalogUrl)).json()).queued,true);
    assert.equal(await catalogNext(db),true);
    await taxonomySearch.getByText('자료 재처리 완료 1개 · 실패 0개 · 자료 없음 0개').waitFor();
    const bibliographyFormats:string[]=[];
    const routeBibliography = (url:URL) => url.pathname.endsWith('/admin/catalog/bibliography-candidates');
    await taxonomySearch.route(routeBibliography,async route=>{
      const format = new URL(route.request().url()).searchParams.get('format');
      bibliographyFormats.push(format!);
      const candidates = format === 'pdf' ? [{id,name:'서지 후보.pdf',location:['팀 문서 공간']}] : [];
      await route.fulfill({json:{candidates}});
    });
    await button(taxonomySearch,'추가 작업').click();
    await button(taxonomySearch,'형식별 서지 재처리').click();
    const batchDialog = taxonomySearch.getByRole('dialog',{name:'형식별 서지 재처리'});
    await batchDialog.getByText('재처리할 후보가 없습니다.').waitFor();
    assert.equal((await (await owner.request.get(catalogUrl)).json()).queued,false);
    await batchDialog.getByLabel('파일 형식').selectOption('pdf');
    await batchDialog.getByRole('checkbox',{name:/서지 후보.pdf/}).check();
    await batchDialog.getByRole('button',{name:'선택한 1개 재처리'}).click();
    await batchDialog.waitFor({state:'hidden'});
    assert.deepEqual(bibliographyFormats,['epub','pdf']);
    assert.equal((await (await owner.request.get(catalogUrl)).json()).queued,true);
    assert.equal(await catalogNext(db),true);
    await taxonomySearch.getByText('자료 재처리 완료 1개 · 실패 0개 · 자료 없음 0개').waitFor();
    await taxonomySearch.unroute(routeBibliography);

    await button(taxonomySearch,'개정.txt 작업').click();
    await button(taxonomySearch,'상세정보').click();
    const listInformation = taxonomySearch.getByRole('complementary',{name:'선택 세부 정보'});
    await listInformation.getByText('자료 분류',{exact:true}).waitFor();
    await listInformation.getByText(beforeCatalog.keywords[0],{exact:true}).waitFor();
    await listInformation.getByRole('heading',{name:'요약·대표 발췌'}).waitFor();
    await listInformation.getByText(beforeCatalog.extracts[0].text,{exact:true}).waitFor();
    assert.equal(await listInformation.getByRole('link',{name:'원문 위치 열기'}).getAttribute('href'),
      beforeCatalog.extracts[0].previewUrl);
    assert.equal(await taxonomySearch.locator('.workspace-reader').count(),0);
    await listInformation.getByRole('button',{name:'세부 정보 닫기'}).click();
    const modelCatalogUrl = origin + '/api/files/' + id + '/catalog';
    await taxonomySearch.route(modelCatalogUrl,route=>route.fulfill({json:{
      ...beforeCatalog,topics:['API'],keywords:['API'],
      topicEvidence:[{label:'API',evidence:beforeCatalog.extracts.slice(0,1)}],
    }}));
    await button(taxonomySearch,'개정.txt 작업').click();
    await button(taxonomySearch,'상세정보').click();
    await listInformation.getByText('주제별 원문 근거',{exact:true}).click();
    assert.equal(await listInformation.getByRole('link',{name:'원문 근거 1'}).getAttribute('href'),
      beforeCatalog.extracts[0].previewUrl);
    await taxonomySearch.unroute(modelCatalogUrl);
    await taxonomySearch.close();
    assert.equal(beforeCatalog.ready, true);
    assert.equal(beforeCatalog.extracts[0].text, bytes.toString().trim());
    const catalogPage = await owner.context().newPage();
    await catalogPage.goto(hit.previewUrl);
    const catalogDialog = catalogPage.getByRole('dialog', { name: '개정.txt' });
    await catalogDialog.getByRole('button', {name:'문서 보기 방식'}).click();
    await catalogDialog.getByRole('button', {name:'자료 분류·요약'}).click();
    await catalogDialog.getByText('핵심 키워드',{exact:true}).waitFor();
    await catalogDialog.getByLabel('자료 유형 지정').selectOption('specification');
    await catalogDialog.getByLabel('프로젝트').fill('승인 절차');
    await catalogDialog.getByRole('button', {name:'자료 분류 저장'}).click();
    await catalogDialog.getByText('자료 분류를 저장했습니다.').waitFor();
    const [citedSource] = await Promise.all([
      catalogPage.waitForEvent('popup'),
      catalogDialog.getByRole('link', {name:'근거 1 열기'}).click(),
    ]);
    await citedSource.locator('.preview-body mark').getByText(bytes.toString(), {exact:true}).waitFor();
    await citedSource.close();
    await catalogPage.close();
    const replacement = Buffer.from(
      '새 승인 기준은 검토자 두 명의 서명입니다.',
    );
    const prepare = (data: Buffer, revision = 0) =>
      editCall('prepare_file_replacement', {
        fileId: id,
        expectedName: '개정.txt',
        expectedParent: container,
        revision,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
    const cycle = await editing.callTool({
      name: 'move_entry',
      arguments: { id: container, expectedParent: rootId, parent: folderId },
    });
    assert.equal(cycle.isError, true);
    const stalePath = await editing.callTool({
      name: 'prepare_file_replacement',
      arguments: {
        fileId: id,
        revision: 0,
        expectedParent: folderId,
        expectedName: renamed,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    });
    assert.equal(stalePath.isError, true);
    const outdated = await prepare(bytes);
    const staged = await prepare(replacement);
    const put = (ticket: Record<string, unknown>, data: Buffer) =>
      editor.request.put(String(ticket.uploadUrl), {
        headers: {
          Authorization: 'Bearer ' + ticket.uploadToken,
          'Content-Type': 'application/octet-stream',
        },
        data,
      });
    await setAccess('active', false);
    assert.equal((await put(staged, replacement)).status(), 403);
    await setAccess('active', true);
    // Simulate an upload predating file size and hash metadata.
    await db.query(
      'UPDATE doc_artcl SET file_sha256=NULL,file_sz=NULL WHERE artcl_idntfr=$1',
      [id],
    );
    await db.query(
      'ALTER TABLE doc_artcl_ver ADD CONSTRAINT test_history_failure CHECK (cn_ver_no > 0) NOT VALID',
    );
    assert.equal((await put(staged, replacement)).status(), 500);
    assert.deepEqual(await (await get(link)).body(), bytes);
    assert.equal(
      (await db.query('SELECT count(*) FROM doc_artcl_ver')).rows[0].count,
      '0',
    );
    await db.query(
      'ALTER TABLE doc_artcl_ver DROP CONSTRAINT test_history_failure',
    );
    const writes = await Promise.all([
      put(staged, replacement),
      put(staged, replacement),
    ]);
    assert.deepEqual(
      writes.map((r) => r.status()),
      [200, 200],
    );
    const history = async () =>
      (
        await db.query(
          'SELECT * FROM doc_artcl_ver WHERE artcl_idntfr=$1 ORDER BY cn_ver_no',
          [id],
        )
      ).rows;
    const [first] = await history();
    assert.equal((await history()).length, 1);
    assert.equal(first.cn_ver_no, 0);
    assert.equal(Number(first.file_sz), bytes.length);
    assert.equal(
      first.file_sha256,
      createHash('sha256').update(bytes).digest('hex'),
    );
    assert.equal(
      first.creatr_acnt_idntfr,
      (await (await editor.request.get(origin + '/api/me')).json()).id,
    );
    assert.ok(first.reg_dt);
    const prior = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: first.s3_objt_key }),
    );
    assert.deepEqual(
      Buffer.from(await prior.Body!.transformToByteArray()),
      bytes,
    );

    assert.equal((await put(outdated, bytes)).status(), 409);
    assert.deepEqual((await search()).results, []);
    assert.deepEqual((await (await get(text)).json()).segments, []);
    const pendingCatalog = (await (await owner.request.get(catalogUrl)).json());
    assert.equal(pendingCatalog.ready, false);
    assert.deepEqual(pendingCatalog.extracts, []);
    assert.equal(pendingCatalog.type, 'specification');
    assert.equal(pendingCatalog.project, '승인 절차');
    assert.deepEqual(await (await get(preview)).body(), replacement);
    await extractNext(
      db,
      async (key) =>
        (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })))
          .Body as Readable,
    );
    assert.equal(await indexNext(db, embeddings), true);
    while (await catalogNext(db)) {}
    const refreshedCatalog = (await (await owner.request.get(catalogUrl)).json());
    assert.equal(refreshedCatalog.ready, true);
    assert.equal(refreshedCatalog.revision, 1);
    assert.equal(refreshedCatalog.extracts[0].text, replacement.toString());
    assert.equal(refreshedCatalog.manualType, 'specification');
    assert.equal(refreshedCatalog.project, '승인 절차');
    const newHits = (
      await read('search_passages', {
        question: '승인을 받으려면 몇 명이 서명해야 하나요?',
      })
    ).results;
    assert.equal(newHits.length, 1);
    assert.equal(newHits[0].text, replacement.toString());
    assert.equal(newHits[0].fileId, id);
    const view = await editor.context().newPage();
    await view.goto(hit.previewUrl);
    await view
      .locator('.workspace-reader')
      .getByText(/파일 내용이 교체되어/)
      .waitFor();
    await view
      .getByRole('dialog', { name: '개정.txt' })
      .getByText(replacement.toString(), { exact: true })
      .waitFor();
    await view.goto(newHits[0].previewUrl);
    await view
      .getByRole('dialog', { name: '개정.txt' })
      .locator('mark')
      .getByText(replacement.toString(), { exact: true })
      .waitFor();
    const plan = (action: 'trash' | 'restore') =>
      editCall('preview_trash_action', { id: container, action });
    const execute = (confirmationId: unknown) =>
      editCall('confirm_trash_action', { confirmationId, confirmed: true });
    const stale = await plan('trash');
    await editCall('create_folder', { name: '추가 폴더', parentId: container });
    const rejected = await editing.callTool({
      name: 'confirm_trash_action',
      arguments: { confirmationId: stale.confirmationId, confirmed: true },
    });
    assert.equal(rejected.isError, true);
    const checked = await plan('trash');
    assert.deepEqual(checked.path, ['팀 문서 공간', '이관']);
    assert.equal(checked.fileCount, 1);
    await execute(checked.confirmationId);
    const replay = await editing.callTool({
      name: 'confirm_trash_action',
      arguments: { confirmationId: checked.confirmationId, confirmed: true },
    });
    assert.equal(replay.isError, true);
    assert.deepEqual((await search()).results, []);
    assert.equal((await get(preview)).status(), 404);
    await view.reload();
    await view
      .getByRole('alert')
      .filter({ hasText: '파일을 찾을 수 없습니다.' })
      .first()
      .waitFor();
    const listing = await editCall('list_trash', {});
    assert.ok(
      (listing.entries as { id: string }[]).some(
        (entry) => entry.id === container,
      ),
    );
    const restore = await plan('restore');
    await execute(restore.confirmationId);
    assert.equal((await search()).results[0].previewUrl, newHits[0].previewUrl);
    await view.reload();
    await view
      .getByRole('dialog', { name: '개정.txt' })
      .locator('mark')
      .getByText(replacement.toString(), { exact: true })
      .waitFor();
    assert.equal(
      (await db.query('SELECT count(*) FROM objt_del_wait')).rows[0].count,
      '0',
    );
    for (let revision = 1; revision <= 4; revision++) {
      const next = Buffer.from('수정 ' + revision);
      assert.equal(
        (await put(await prepare(next, revision), next)).status(),
        200,
      );
    }
    assert.deepEqual(
      (await history()).map((row) => row.cn_ver_no),
      [2, 3, 4],
    );
    // Query using the same MCP connection and reopen the original citation
    // after each transition. Only the current passage may be returned.
    async function checkRevision(body: string, staleCitation: string) {
      assert.deepEqual((await search()).results, []);
      assert.equal(
        await extractNext(
          db,
          async (key) =>
            (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })))
              .Body as Readable,
        ),
        true,
      );
      assert.equal(await indexNext(db, embeddings), true);
      const hits = (await search()).results;
      assert.deepEqual(
        hits.map((h: typeof hit) => [h.fileId, h.text, h.unit, h.start, h.end]),
        [[id, body, 'line', 1, 1]],
      );
      const downloaded = await get(link);
      assert.equal(downloaded.status(), 200);
      assert.equal(
        createHash('sha256')
          .update(await downloaded.body())
          .digest('hex'),
        createHash('sha256').update(body).digest('hex'),
      );
      await view.goto(staleCitation);
      await view.locator('.workspace-reader').getByText(body, { exact: true }).waitFor();
      await view.goto(hits[0].previewUrl);
      await view
        .locator('.workspace-reader mark')
        .getByText(body, { exact: true })
        .waitFor();
      return hits[0].previewUrl as string;
    }
    const beforeRestore = await checkRevision('수정 4', hit.previewUrl);
    const restoreArgs = { fileId: id, sourceRevision: 2, expectedRevision: 5 };
    const restoreWeb = (sourceRevision: number, expectedRevision: number) =>
      editor.request.post(link + '/versions/restore', {
        headers: { Origin: origin },
        data: { sourceRevision, expectedRevision },
      });
    await setAccess('active', true, 'viewer');
    assert.equal((await get(link + '/versions')).status(), 200);
    assert.equal(
      (await read('list_file_versions', { fileId: id })).currentRevision,
      5,
    );
    assert.equal((await restoreWeb(2, 5)).status(), 403);
    assert.ok(
      !(await editing.listTools()).tools.some(
        (t) => t.name === 'restore_file_version',
      ),
    );
    await setAccess('active', false);
    assert.equal((await get(link + '/versions')).status(), 403);
    await assert.rejects(call('list_file_versions', { fileId: id }), {
      code: 403,
    });
    await setAccess('active', true);
    const saved = await read('list_file_versions', { fileId: id });
    assert.deepEqual(
      saved.versions.map((v: { revision: number }) => v.revision),
      [5, 4, 3, 2],
    );
    const [fromMcp, fromWeb] = await Promise.all([
      editCall('restore_file_version', restoreArgs),
      restoreWeb(2, 5),
    ]);
    assert.equal(fromWeb.status(), 200);
    assert.deepEqual(await fromWeb.json(), fromMcp);
    assert.equal(fromMcp.id, id);
    assert.equal(fromMcp.revision, 6);
    await checkRevision('수정 1', beforeRestore);
    assert.equal(fromMcp.sha256, saved.versions[3].sha256);
    assert.equal(
      createHash('sha256')
        .update(await (await get(link)).body())
        .digest('hex'),
      fromMcp.sha256,
    );
    assert.equal((await restoreWeb(3, 5)).status(), 409);
    assert.equal((await restoreWeb(2, 6)).status(), 404);
    assert.deepEqual(
      (await history()).map((row) => row.cn_ver_no),
      [3, 4, 5],
    );
    // Exercise the same budget algorithm with a small cap in the isolated schema.
    const latest = (await history()).at(-1)!;
    await transaction(db, async (client) => {
      await pruneHistory(client, id, Number(latest.file_sz));
    });
    assert.deepEqual(
      (await history()).map((row) => row.cn_ver_no),
      [5],
    );
    assert.equal(
      (await db.query('SELECT count(*) FROM objt_del_wait')).rows[0].count,
      '5',
    );
    assert.equal((await (await get(link)).body()).toString(), '수정 1');
    const versionsPage = await editor.context().newPage();
    await versionsPage.goto(hit.previewUrl);
    const previewDialog = versionsPage.getByRole('dialog', {
      name: '개정.txt',
    });
    await previewDialog.getByRole('button', {name:'문서 보기 방식'}).click();
    await previewDialog.getByRole('button', { name: '버전 기록' }).click();
    await versionsPage.setViewportSize({ width: 390, height: 844 });
    const currentCard = previewDialog.locator('.version-current');
    await currentCard.getByText('현재 버전', { exact: true }).waitFor();
    await currentCard.getByText('무결성 확인').click();
    await currentCard
      .getByRole('button', { name: '웹 원본 내려받아 비교' })
      .click();
    await currentCard
      .getByRole('status')
      .filter({ hasText: 'SHA-256 일치' })
      .waitFor();
    await currentCard.getByLabel('내 파일과 비교').setInputFiles({
      name: '검증.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('수정 2'),
    });
    await currentCard
      .getByRole('status')
      .filter({ hasText: 'SHA-256 불일치' })
      .waitFor();
    assert.ok(
      await currentCard.evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    await previewDialog.getByRole('button', { name: 'v5 복원' }).click();
    await previewDialog
      .getByRole('button', { name: '취소', exact: true })
      .click();
    await previewDialog.getByRole('button', { name: 'v5 복원' }).click();
    await previewDialog.getByRole('button', { name: '복원 확인' }).click();
    await versionsPage
      .getByText('v7으로 복원했습니다.', { exact: true })
      .waitFor();
    assert.equal((await (await get(link)).body()).toString(), '수정 4');
    await checkRevision('수정 4', beforeRestore);
    await versionsPage.close();
    await view.close();
    await db.query('UPDATE objt_del_wait SET del_after_dt=now()');
    assert.equal(
      await disposeReplacedObject(db, async (key) => {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      }),
      true,
    );
    const postAs = (page: Page, path: string, data: object = {}) =>
      page.request.post(origin + '/api/' + path, {
        headers: { Origin: origin },
        data,
      });
    const purge = (page: Page, action: string, data: object) =>
      postAs(page, 'trash/purge/' + action, data);
    const selected = { scope: 'selected', id: container };
    const all = { scope: 'all' };
    const moveToTrash = async (entry: string) => {
      assert.equal(
        (await postAs(editor, 'entries/' + entry + '/trash')).status(),
        204,
      );
    };
    const currentKey = (
      await db.query(
        'SELECT s3_objt_key FROM doc_artcl WHERE artcl_idntfr=$1',
        [id],
      )
    ).rows[0].s3_objt_key;
    const oldVersions = await history();
    const verKeys = oldVersions.map((v) => v.s3_objt_key as string);
    assert.ok(verKeys.length);
    if (!env.CIBO_ACCEPTANCE_EMBED_MODEL) {
      const unpriced = embeddingProvider(
        {
          ...fixtureModel,
          CIBO_EMBED_MODEL: 'unreported',
          CIBO_EMBED_USD_PER_MILLION: '',
        },
        meter,
      )!;
      await unpriced.embed(['사용량 미제공 시험'], {
        space: 1,
        purpose: 'web',
      });
      const summary = await (
        await owner.request.get(origin + '/api/admin/indexing')
      ).json();
      assert.equal(summary.currentModel, 'acceptance@2');
      const measured = summary.usage.filter(
        (r: any) => r.model === 'acceptance',
      );
      assert.deepEqual(measured.map((r: any) => r.purpose).sort(), [
        'index',
        'mcp',
        'web',
      ]);
      for (const row of measured) {
        assert.equal(row.provider, '127.0.0.1');
        assert.equal(row.dimensions, 2);
        assert.equal(Number(row.tokens), Number(row.requests) * 125);
        assert.equal(Number(row.usd), (Number(row.tokens) * 0.02) / 1e6);
      }
      const unknown = summary.usage.find((r: any) => r.model === 'unreported');
      assert.deepEqual([unknown.unknown, unknown.priced], ['1', '0']);
      await setting(owner,'토큰 및 비용');
      await owner.getByRole('region',{name:'모델별 토큰 및 비용'})
        .locator('li').filter({hasText:'unreported'}).filter({hasText:'미산정'}).waitFor();
    }
    const duplicateBytes = Buffer.from('중복 교체 독립 원본');
    const otherOriginal = await owner.request.post(origin+'/api/files?'+new URLSearchParams({parent:rootId,name:'중복 교체 시험.txt'}),{
      headers:{Origin:origin,'Content-Type':'application/octet-stream'},data:duplicateBytes,
    });
    assert.equal(otherOriginal.status(),201);
    const beforeDuplicate = await read('list_file_versions',{fileId:id});
    assert.equal((await put(await prepare(duplicateBytes,beforeDuplicate.currentRevision),duplicateBytes)).status(),409);
    assert.deepEqual(await read('list_file_versions',{fileId:id}),beforeDuplicate);
    const otherSpace = randomUUID();
    await db.query("INSERT INTO doc_space VALUES (2,'다른 공간')");
    await db.query(
      "INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,artcl_nm,del_grp_idntfr) VALUES ($1,2,'다른 공간 시험',$1)",
      [otherSpace],
    );
    const foreignChild = randomUUID();
    await db.query(
      "INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,up_artcl_idntfr,artcl_nm,del_grp_idntfr) VALUES ($1,2,$2,'다른 공간 폴더',$1)",
      [foreignChild, otherSpace],
    );
    await moveToTrash(folderId);
    await moveToTrash(container);
    for (const scope of [all, selected]) {
      assert.equal((await purge(editor, 'preview', scope)).status(), 403);
      assert.equal(
        (
          await purge(editor, 'confirm', { ...scope, token: 'invalid' })
        ).status(),
        403,
      );
    }
    assert.equal((await purge(owner, 'preview', selected)).status(), 409);
    assert.equal(
      (
        await purge(owner, 'preview', { scope: 'selected', id: foreignChild })
      ).status(),
      409,
    );
    // Clear the separately trashed child first; deleting its parent must not include it.
    const separate = { scope: 'selected', id: folderId };
    const planChild = await (await purge(owner, 'preview', separate)).json();
    assert.equal(
      (
        await purge(owner, 'confirm', { ...separate, token: planChild.token })
      ).status(),
      200,
    );
    const unknown = await (await purge(owner, 'preview', selected)).json();
    assert.ok(unknown.coverage.unknown > 0);
    await mkdir(join(backupDirectory, 'status/coverage'), { recursive: true });
    await writeFile(
      join(backupDirectory, 'status/coverage', archiveName + '.json'),
      JSON.stringify([currentKey]),
    );
    const known = await (await purge(owner, 'preview', selected)).json();
    assert.equal(known.files, 1);
    assert.equal(known.versions, verKeys.length);
    assert.equal(
      known.bytes,
      Buffer.byteLength('수정 4') +
        oldVersions.reduce((n, v) => n + Number(v.file_sz), 0),
    );
    assert.deepEqual(known.coverage, {
      archives: 1,
      unknown: 0,
      currentIncluded: 1,
      versionsIncluded: 0,
    });
    assert.equal(
      (
        await purge(owner, 'confirm', { ...selected, token: unknown.token })
      ).status(),
      409,
    );
    await setting(owner,'멤버 관리');
    // Keep this same web document and OAuth client for all grant transitions.
    await editor.goto(origin);
    await openTeamDrive(editor);
    await button(editor,'휴지통').click();
    const trash = editor.getByRole('region', { name: '휴지통', exact: true });
    const emptyTrash=button(editor,'휴지통 비우기');
    await trash.getByText('이관',{exact:true}).first().waitFor();
    assert.equal(await emptyTrash.count(),0);
    const editorAccount = (await (await editor.request.get(origin+'/api/me')).json()).id;
    async function setPurgeGrant(enabled: boolean) {
      // Hold an old list response until the save and its authoritative read complete.
      const captured=Promise.withResolvers<void>();
      const release=Promise.withResolvers<void>();
      const delivered=Promise.withResolvers<void>();
      await owner.route(accountUrl,async route=>{
        const snapshot=await route.fetch();
        captured.resolve();
        await release.promise;
        await route.fulfill({response:snapshot});
        delivered.resolve();
      },{times:1});
      await owner.locator('.account-settings').getByRole('button',{name:'새로고침',exact:true}).first().click();
      await captured.promise;
      const permission=form.getByLabel('휴지통 비우기 권한',{exact:true});
      try {
        await openAccessEditor();
        await permission.setChecked(enabled);
        await setAccess('active', true);
      } finally {
        release.resolve();
      }
      await delivered.promise;
      await owner.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      await openAccessEditor();
      assert.equal(await permission.isChecked(),enabled);
      await owner.getByRole('dialog',{name:'사용자 권한 편집'}).press('Escape');
      await emptyTrash.waitFor({state:enabled?'visible':'hidden'});
      const grant=(await db.query(
        "SELECT trash_purge_yn,drive_root_allowed(acnt_idntfr,1,1,'purge') AS effective FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=1",
        [editorAccount])).rows[0];
      assert.deepEqual(grant,{trash_purge_yn:enabled,effective:enabled});
      const account=(await (await owner.request.get(accountUrl)).json()).find((a:{id:string})=>a.id===editorAccount);
      assert.equal(account.purge,enabled);
      assert.equal((await (await editor.request.get(origin+'/api/me')).json()).purge,enabled);
      assert.equal((await purge(editor,'preview',selected)).status(),enabled?200:403);
      const entries=(await editCall('list_trash',{})).entries as {id:string}[];
      assert.ok(entries.some(entry=>entry.id===container));
      assert.ok(!(await editing.listTools()).tools.some(tool=>tool.name.includes('purge')));
      const invalid=await editing.callTool({name:'preview_trash_action',arguments:{id:container,action:'purge'}});
      assert.ok(invalid.isError);
    }
    await setPurgeGrant(true);
    const delegated = await (await purge(editor, 'preview', selected)).json();
    await trash.getByRole('button', { name: '이관 영구 삭제' }).click();
    await trash.getByRole('button',{name:'삭제 확정'}).waitFor();
    await setPurgeGrant(false);
    await trash.getByRole('button',{name:'삭제 확정'}).waitFor({state:'hidden'});
    assert.equal(
      (
        await purge(editor, 'confirm', { ...selected, token: delegated.token })
      ).status(),
      403,
    );
    await setPurgeGrant(true);
    assert.equal(await trash.getByRole('button',{name:'삭제 확정'}).count(),0);
    await trash.getByRole('button', { name: '이관 영구 삭제' }).click();
    await trash.getByText(/과거 버전/).waitFor();
    await trash.getByRole('button', { name: '삭제 확정' }).click();
    await operationToast
      .getByRole('status')
      .filter({ hasText: '저장소 정리' })
      .waitFor();
    assert.equal((await get(link)).status(), 404);
    assert.deepEqual((await search()).results, []);
    for (const table of [
      'doc_artcl',
      'doc_artcl_ver',
      'doc_artcl_txt',
      'doc_sctn_idx',
    ])
      assert.equal(
        (
          await db.query('SELECT 1 FROM ' + table + ' WHERE artcl_idntfr=$1', [
            id,
          ])
        ).rowCount,
        0,
      );
    const leftover = await postAs(owner, 'folders', {
      name: '전체 비우기 시험',
    });
    assert.equal(leftover.status(), 201);
    const another = (await leftover.json()).id;
    const fullFile = await owner.request.post(
      origin +
        '/api/files?' +
        new URLSearchParams({ parent: another, name: '전체 시험.txt' }),
      {
        headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
        data: Buffer.from('비우기 시험'),
      },
    );
    assert.equal(fullFile.status(), 201);
    const fullId = (await fullFile.json()).id;
    const fullKey = (
      await db.query(
        'SELECT s3_objt_key FROM doc_artcl WHERE artcl_idntfr=$1',
        [fullId],
      )
    ).rows[0].s3_objt_key;
    await moveToTrash(another);
    const stalePurge = await (await purge(owner, 'preview', all)).json();
    const extra = (
      await (await postAs(owner, 'folders', { name: '확인 후 추가' })).json()
    ).id;
    await moveToTrash(extra);
    assert.equal(
      (
        await purge(owner, 'confirm', { ...all, token: stalePurge.token })
      ).status(),
      409,
    );
    await trash.getByRole('button', { name: '드라이브로 돌아가기' }).click();
    await editor.setViewportSize({width:390,height:844});
    await button(editor,'메뉴 열기').click();
    await editor.getByRole('dialog',{name:'사이드바'}).getByRole('navigation',{name:'보조 메뉴'})
      .getByRole('button',{name:'휴지통',exact:true}).click();
    await trash.getByRole('heading',{name:'휴지통',exact:true}).waitFor();
    assert.ok(await editor.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await trash.getByRole('button', { name: '휴지통 비우기' }).click();
    await trash.getByRole('button', { name: '삭제 확정' }).click();
    await trash.getByText('휴지통이 비어 있습니다.').waitFor();
    await editor.setViewportSize({width:1400,height:900});
    assert.equal(
      (
        await db.query('SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1', [
          foreignChild,
        ])
      ).rowCount,
      1,
    );
    assert.equal(
      (
        await db.query('SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1', [
          rootId,
        ])
      ).rowCount,
      1,
    );
    await db.query('UPDATE objt_del_wait SET del_after_dt=now()');
    let failedKey = '';
    await disposeReplacedObject(db, async (key) => {
      failedKey = key;
      throw Error('temporary outage');
    });
    assert.equal(
      (
        await db.query(
          'SELECT 1 FROM objt_del_wait WHERE s3_objt_key=$1 AND del_after_dt>now()',
          [failedKey],
        )
      ).rowCount,
      1,
    );
    await db.query('UPDATE objt_del_wait SET del_after_dt=now()');
    while (
      await disposeReplacedObject(db, async (key) => {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      })
    ) {}
    for (const key of [currentKey, fullKey, ...verKeys])
      await assert.rejects(
        s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
        (e: any) => e.$metadata?.httpStatusCode === 404,
      );
    // Existing decomposed filenames must retain their original spelling and ID.
    const readToolSpec = (await mcp.listTools()).tools.find(
      (t) => t.name === 'read_file_text',
    );
    assert.match(
      readToolSpec?.description ?? '',
      /segments.*3 segments, maximum 10/i,
    );
    const shelf = (
      await (await postAs(owner, 'folders', { name: '인용 서가' })).json()
    ).id;
    const emptyShelf = (
      await (await postAs(owner, 'folders', { name: '다른 서가' })).json()
    ).id;
    const epub = await readFile(
      new URL('../fixtures/sample.epub', import.meta.url),
    );
    const books = [];
    for (const form of ['NFC', 'NFD'] as const) {
      const name = (form==='NFC'?'합성 한글 서적':'합성 한글서적').normalize(form) + '-' + form + '.epub';
      // Add a legal ZIP archive comment to distinguish the two EPUB byte streams.
      const bookBytes=Buffer.from(epub);
      assert.equal(bookBytes.readUInt32LE(bookBytes.length-22),0x06054b50);
      bookBytes.writeUInt16LE(form.length,bookBytes.length-2);
      const uploaded = await owner.request.post(
        origin + '/api/files?' + new URLSearchParams({ parent: shelf, name }),
        {
          headers: {
            Origin: origin,
            'Content-Type': 'application/octet-stream',
          },
          data: Buffer.concat([bookBytes,Buffer.from(form)]),
        },
      );
      assert.equal(uploaded.status(), 201);
      books.push({ id: (await uploaded.json()).id, name });
    }
    await editor.reload();
    await openTeamDrive(editor);
    if(await button(editor,'검색 필터').getAttribute('aria-expanded')==='false') await button(editor,'검색 필터').click();
    await editor.getByLabel('파일 검색 범위').selectOption('space');
    const fileSearch = editor.getByRole('searchbox',{name:'파일명 검색'});
    for (const form of ['NFC', 'NFD'] as const) {
      for (const [keyword, first] of [
        ['한글 서적', books[0]],
        ['한글서적', books[1]],
      ] as const) {
        const query = keyword.normalize(form);
        await fileSearch.fill(query);
        const webRows = await (
          await editor.request.get(
            origin + '/api/search?' + new URLSearchParams({ q: query }),
          )
        ).json();
        const mcpRows = (await read('search_files', { query, folderId: shelf }))
          .entries;
        for (const rows of [webRows, mcpRows]) {
          assert.equal(rows.length, 2);
          assert.equal(rows[0].id, first.id);
        }
        const nextPage = await read('search_files', {
          query,
          folderId: shelf,
          limit: 1,
          offset: 1,
        });
        assert.equal(nextPage.entries[0].id, mcpRows[1].id);
        for (const book of books) {
          assert.ok(
            webRows.some(
              (row: { id: string; name: string }) =>
                row.id === book.id && row.name === book.name,
            ),
          );
          assert.ok(
            mcpRows.some(
              (row: { id: string; name: string }) =>
                row.id === book.id && row.name === book.name,
            ),
          );
          await button(editor,book.name+' 미리보기').waitFor();
        }
        assert.deepEqual(
          (await read('search_files', { query, folderId: emptyShelf })).entries,
          [],
        );
      }
    }
    await fileSearch.fill('');
    const fixture = (file:string) => fileURLToPath(new URL(file,import.meta.url));
    const fixturePython = env.CIBO_EXTRACT_PYTHON || fixture('../extraction/.venv/bin/python');
    const pdfBytes = JSON.parse(execFileSync(fixturePython,
      [fixture('../fixtures/comparison.py')],{encoding:'utf8'})).at(-1);
    const pdfUpload = await owner.request.post(origin+'/api/files?'+new URLSearchParams({parent:shelf,name:'로봇 안내서.pdf'}),{
      headers:{Origin:origin,'Content-Type':'application/octet-stream'},data:Buffer.from(pdfBytes,'base64')
    });
    assert.equal(pdfUpload.status(),201);
    const pdfId = (await pdfUpload.json()).id;
    const {rows:[pdfFile]} = await db.query('SELECT s3_objt_key AS key FROM doc_artcl WHERE artcl_idntfr=$1',[pdfId]);
    let pdfAttempts = 0;
    while (await extractNext(db,async (key)=>{
      // Simulate a failed primary parse before supplying the valid original to the fallback.
      if (key===pdfFile.key && ++pdfAttempts===1) return Readable.from(Buffer.from('invalid PDF bytes'));
      return (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable;
    })) {}
    assert.equal(pdfAttempts,2);
    while (await thumbnailNext(db, async (key) =>
      (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body as Readable)) {}
    const thumbs = await owner.context().newPage();
    await thumbs.setViewportSize({width:1400,height:900});
    await thumbs.goto(origin);
    await openTeamDrive(thumbs);
    await button(thumbs,'목록 보기').click();
    const thumbTable = thumbs.getByRole('table', {name:'파일 목록'});
    await thumbTable.getByRole('button',{name:/^인용 서가 \d+개$/}).click();
    const thumb = thumbTable.getByRole('button',{name:'로봇 안내서.pdf 미리보기'}).locator('img');
    await thumb.waitFor({state:'visible'});
    await thumbs.waitForFunction(id=>document.querySelector<HTMLImageElement>(
      'img[src="/api/files/'+id+'/thumbnail"]')?.naturalWidth, pdfId);
    const geometry=await thumb.evaluate(image=>{
      const slot=image.parentElement!;
      const title=slot.nextElementSibling!;
      return {
        row:image.closest('tr')!.getBoundingClientRect().height,
        slot:slot.getBoundingClientRect().width,
        cover:image.getBoundingClientRect().height,
        gap:title.getBoundingClientRect().left-slot.getBoundingClientRect().right,
      };
    });
    assert.deepEqual(geometry,{row:56,slot:42,cover:40,gap:13});
    await button(thumbs,'격자 보기').click();
    await thumbs.close();
    const pdfSource = await read('read_file_text',{fileId:pdfId,limit:1});
    const pdfLink = new URL(pdfSource.citations[0]);
    const workspacePdf = await editor.context().newPage();
    for (const width of [1400,390]) {
      await workspacePdf.setViewportSize({width,height:900});
      const link = new URL(pdfLink);
      link.searchParams.delete('read');
      await workspacePdf.goto(link.href);
      const view = workspacePdf.locator('.workspace-reader');
      await view.locator('.pdf-sheet[data-page="1"] .pdf-hit').first().waitFor();
      const canvas = await view.locator('canvas').boundingBox();
      assert.ok(canvas && canvas.width <= width);
      const toolbar=view.locator('header').first();
      await toolbar.getByRole('button',{name:'다음 페이지',exact:true}).click();
      assert.equal(await toolbar.getByRole('spinbutton',{name:'페이지'}).inputValue(),'2');
      await view.getByRole('button',{name:'본문 이전 페이지'}).click();
      assert.equal(await toolbar.getByRole('spinbutton',{name:'페이지'}).inputValue(),'1');
    }
    await workspacePdf.close();
    pdfLink.searchParams.set('read','1');
    const pdfReader = await editor.context().newPage();
    await pdfReader.goto(pdfLink.href);
    const pdf = pdfReader.getByRole('region',{name:'독서 뷰어'});
    await pdf.locator('.pdf-sheet[data-page="1"] .pdf-hit').first().waitFor();
    await pdf.getByText('인용 구절',{exact:true}).click();
    await pdf.locator('mark').getByText('Robotics reference guide',{exact:true}).waitFor();
    await pdf.getByRole('spinbutton',{name:'페이지'}).fill('2');
    await pdf.getByRole('button',{name:'이동',exact:true}).click();
    pdfLink.searchParams.delete('segment');
    await pdfReader.goto(pdfLink.href);
    await pdf.locator('.pdf-sheet[data-page="2"] canvas').waitFor();
    assert.equal(await pdf.getByRole('spinbutton',{name:'페이지'}).inputValue(),'2');
    await pdfReader.setViewportSize({width:390,height:844});
    await pdf.getByRole('searchbox',{name:'PDF 문서 내 검색'}).fill('Robotics reference guide');
    await pdf.getByRole('button',{name:'찾기',exact:true}).click();
    await pdf.locator('.pdf-sheet[data-page="1"] .pdf-hit').first().waitFor();
    const mobilePdf = await pdf.locator('canvas').boundingBox();
    assert.ok(mobilePdf && mobilePdf.width<=390);
    await pdfReader.close();
    const markdownUpload = await owner.request.post(origin+'/api/files?'+new URLSearchParams({parent:shelf,name:'독서 시험.md'}),{
      headers:{Origin:origin,'Content-Type':'application/octet-stream'},
      data:Buffer.from('# 첫 주제\n\n가상 기록\n\n## 두 번째 주제\n\n별솔 도서관 점검 코드 DALBIT-8047\n')
    });
    assert.equal(markdownUpload.status(),201);
    const mdId=(await markdownUpload.json()).id;
    while(await extractNext(db,async key=>(await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable)) {}
    const mdText = await read('read_file_text',{fileId:mdId,limit:10});
    const target = mdText.segments.findIndex((part:{text:string})=>part.text.includes('DALBIT-8047'));
    assert.ok(target>=0);
    const mdReader=await editor.context().newPage();
    await mdReader.goto(mdText.citations[target]);
    const mdPanel=mdReader.getByRole('region',{name:'독서 뷰어'});
    await mdPanel.locator('[data-citation]').filter({hasText:'DALBIT-8047'}).waitFor();
    await mdPanel.getByRole('button',{name:'목차 열기'}).click();
    await mdPanel.getByRole('navigation',{name:'Markdown 목차'}).getByRole('button',{name:'첫 주제'}).click();
    await mdPanel.getByRole('searchbox',{name:'Markdown 문서 내 검색'}).fill('DALBIT-8047');
    await mdPanel.getByRole('button',{name:'다음 결과'}).click();
    await mdPanel.locator('[data-search-hit]').waitFor();
    const workspaceMarkdownLink = new URL(mdText.citations[target]);
    workspaceMarkdownLink.searchParams.delete('read');
    for (const width of [1400,390]) {
      await mdReader.setViewportSize({width,height:900});
      await mdReader.goto(workspaceMarkdownLink.href);
      const reader=mdReader.locator('.workspace-reader');
      await reader.locator('[data-citation]').filter({hasText:'DALBIT-8047'}).waitFor();
      await reader.locator('header').first().getByRole('button',{name:'목차 열기'}).click();
      await reader.getByRole('navigation',{name:'Markdown 목차'}).getByRole('button',{name:'첫 주제'}).click();
    }
    await mdReader.close();

    // Existing caches have titles but no provenance; preserve file, segment and offsets.
    const legacyParts = (
      await db.query(
        'SELECT src_sctn_list FROM doc_artcl_txt WHERE artcl_idntfr=$1',
        [books[0].id],
      )
    ).rows[0].src_sctn_list;
    const legacy = legacyParts.map(({ titleSource, tocPath, ...p }: any) => ({
      ...p,
      chapterTitle: '합성 책 제목',
    }));
    legacy[2].text = '전자책 발행\n2016\n년\n05\n월\n13\n일\n전화\n02\n–\n325\n–\n5544\n' +
      '주소 서울시 예시구 양화로\n7\n길\n83\nISBN\n978\n-\n89\n-\n6848\n-\n932\n-\n7\n95000\n' +
      legacy[2].text;
    await db.query(
      'UPDATE doc_artcl_txt SET src_sctn_list=$1 WHERE artcl_idntfr=$2',
      [JSON.stringify(legacy), books[0].id],
    );
    const { rows: [projected] } = await db.query(
      `SELECT (cmp_src_meta->>'segments')::int AS segments,
        cmp_src_meta->'headings' AS headings FROM doc_artcl_txt WHERE artcl_idntfr=$1`,
      [books[0].id],
    );
    assert.deepEqual(projected, { segments: legacy.length, headings: ['합성 책 제목'] });
    const legacyMeta = await read('get_file_metadata', { fileId: books[0].id });
    assert.deepEqual(
      legacyMeta.chapters.map((c: any) => [c.title, c.offset, c.titleSource]),
      [
        ['구간 1', 0, 'section'],
        ['구간 2', 1, 'section'],
        ['구간 3', 2, 'section'],
      ],
    );
    const old = await editor.context().newPage();
    const legacyText = legacy[2].text as string;
    const phrase = '🧭 한글';
    const charOffset = Array.from(
      legacyText.slice(0, legacyText.indexOf(phrase)),
    ).length;
    await old.goto(
      origin +
        '/?file=' +
        books[0].id +
        '&segment=2&offset=' +
        charOffset +
        '&length=' +
        Array.from(phrase).length,
    );
    const oldBook = old.getByRole('region', { name: '책 본문' });
    await oldBook.getByRole('heading', { name: '구간 3' }).waitFor();
    await oldBook.locator('mark').getByText(phrase, { exact: true }).waitFor();
    const readableText = (await oldBook.locator('.book-segment').allTextContents()).join('').replaceAll('\u2060','');
    assert.match(readableText,/2016년 05월 13일/);
    assert.match(readableText,/02–325–5544/);
    assert.match(readableText,/양화로7길 83/);
    assert.match(readableText,/ISBN 978-89-6848-932-7\n95000/);
    await old.close();
    const chapterRead = await read('read_file_text', {
      fileId: books[1].id,
      range: { unit: 'chapter', start: 3, end: 3 },
      limit: 1,
    });
    assert.equal(chapterRead.segments.length, 1);
    const quote = '셋째 장 🧭 한글과 이모지 경계 📚';
    assert.equal(chapterRead.segments[0].text, quote);
    const citation = new URL(chapterRead.citations[0]);
    assert.equal(
      citation.searchParams.get('length'),
      String(Array.from(quote).length),
    );
    const standalone = await editor.context().newPage();
    const readingUrl = new URL(citation);
    readingUrl.searchParams.set('read','1');
    await standalone.goto(readingUrl.href);
    const reading = standalone.getByRole('region',{name:'독서 뷰어'});
    await reading.locator('mark').getByText(quote,{exact:true}).waitFor();
    const initialHtml = await (await standalone.request.get(readingUrl.href)).text();
    assert.match(initialHtml,/class="session-landing"/);
    assert.doesNotMatch(initialHtml,/data-layout="session"|class="drive-masthead"/);
    assert.doesNotMatch(initialHtml,/class="drive-landing"/);
    const sessionGate = Promise.withResolvers<void>();
    const sessionPath = origin + '/api/me';
    await standalone.route(sessionPath, async route => {
      await sessionGate.promise;
      await route.continue();
    });
    try {
      await standalone.reload({waitUntil:'domcontentloaded'});
      const loading = standalone.getByRole('region',{name:'Cibo Drive 시작'})
        .getByRole('status').filter({hasText:'전용 뷰어를 여는 중…'});
      const indicator = loading.locator('.loading-spinner');
      await indicator.waitFor();
      assert.equal(await indicator.getAttribute('aria-hidden'),'true');
      assert.equal(await standalone.locator('.session-landing .content-skeleton').count(),0);
      await standalone.emulateMedia({reducedMotion:'reduce'});
      assert.equal(await indicator.evaluate(el=>getComputedStyle(el).animationName),'none');
      await standalone.emulateMedia({reducedMotion:'no-preference'});
      assert.equal(await standalone.getByRole('button',{name:'로그인',exact:true}).count(),0);
    } finally {
      sessionGate.resolve();
    }
    await reading.locator('mark').getByText(quote,{exact:true}).waitFor();
    await standalone.unroute(sessionPath);
    assert.equal(await standalone.locator('dialog.preview').count(),0);
    await standalone.getByRole('button',{name:'목차 열기'}).click();
    await standalone.getByRole('navigation',{name:'챕터 목차'}).getByRole('button',{name:/Part Two/}).click();
    readingUrl.searchParams.delete('segment');
    await standalone.goto(readingUrl.href);
    await reading.getByRole('heading',{name:'Part Two'}).waitFor();
    const reader = await editor.context().newPage();
    await reader.goto(citation.href);
    const chapter = reader.getByRole('region', { name: '책 본문' });
    await chapter.getByText('구간 3', { exact: true }).waitFor();
    await chapter.locator('mark').getByText(quote, { exact: true }).waitFor();
    await button(reader, '어두운 배경').click();
    await reader.reload();
    await reader.locator('.ebook[data-theme="paper"]').waitFor();
    await button(reader, '목차 열기').click();
    await reader.getByRole('navigation', { name: '챕터 목차' })
      .getByRole('button', { name: /Part Two/ }).click();
    await chapter.getByText('구간 2', { exact: true }).waitFor();
    await chapter.focus();
    await chapter.press('ArrowRight');
    await chapter.locator('mark').getByText(quote, { exact: true }).waitFor();
    // A long synthetic chapter spans API batches and many physical pages.
    const parts = Array.from({ length: 12 }, (_, i) => ({
      ...chapterRead.segments[0],
      text: ('산책길 ' + (i + 1) + ' 🧭 한글 문장입니다. ').repeat(85),
    }));
    const originalSections = (
      await db.query(
        'SELECT src_sctn_list FROM doc_artcl_txt WHERE artcl_idntfr=$1',
        [books[1].id],
      )
    ).rows[0].src_sctn_list;
    await db.query(
      'UPDATE doc_artcl_txt SET src_sctn_list=$1 WHERE artcl_idntfr=$2',
      [
        JSON.stringify([
          ...originalSections.filter((p: { start: number }) => p.start < 3),
          ...parts,
        ]),
        books[1].id,
      ],
    );
    const later = await read('read_file_text', {
      fileId: books[1].id,
      range: { unit: 'chapter', start: 3, end: 3 },
      offset: 10,
      limit: 1,
    });
    const fileReader = await editor.context().newPage();
    await fileReader.setViewportSize({width:1440,height:900});
    const fileLink = new URL(later.citations[0]);
    fileLink.searchParams.delete('read');
    await fileReader.goto(fileLink.href);
    const fileBook=fileReader.locator('.workspace-reader .ebook[data-layout="single"]');
    await fileBook.locator('.book-flow').waitFor();
    const paging=fileBook.getByRole('navigation',{name:'전자책 본문 이동'});
    const status=paging.getByRole('status');
    await status.filter({hasText:/현재 구간 (?:[2-9]\d*|1\d+) \/ /}).waitFor();
    const initialPage=await status.textContent();
    const previous=fileBook.getByRole('button',{name:'이전 페이지',exact:true});
    await previous.hover();
    await fileReader.waitForFunction(el=>Number(getComputedStyle(el.querySelector('svg')!).opacity)>0.9,await previous.elementHandle());
    await previous.click();
    assert.notEqual(await status.textContent(),initialPage);
    const next=fileBook.getByRole('button',{name:'다음 페이지',exact:true});
    await next.hover();
    await next.click();
    assert.equal(await status.textContent(),initialPage);
    await paging.getByRole('button',{name:'이전',exact:true}).click();
    assert.notEqual(await status.textContent(),initialPage);
    await paging.getByRole('button',{name:'다음',exact:true}).click();
    assert.equal(await status.textContent(),initialPage);
    await fileReader.setViewportSize({width:390,height:844});
    await fileBook.locator('.book-flow').waitFor();
    assert.ok(await paging.getByRole('button',{name:'다음',exact:true}).isVisible());
    await fileReader.close();
    await reader.setViewportSize({ width: 890, height: 800 });
    await reader.goto(later.citations[0]);
    const leafStatus = reader
      .getByRole('navigation', { name: '전자책 본문 이동' })
      .getByRole('status');
    await reader.locator('.ebook[data-layout="single"] .book-flow').waitFor();
    await leafStatus.filter({ hasText: /현재 구간 (?:[2-9]\d*|1\d+) / }).waitFor();
    // The first fragment of a long citation is on the visible page.
    assert.ok(
      await chapter.locator('mark').evaluate((mark) => {
        const first = mark.getClientRects()[0],
          bounds = mark.closest('.book-clip')!.getBoundingClientRect();
        return first.left >= bounds.left - 1 && first.left < bounds.right;
      }),
    );
    const narrowPaging = await leafStatus.innerText();
    await reader.setViewportSize({ width: 1440, height: 900 });
    await reader.locator('.ebook[data-layout="single"]').waitFor();
    await leafStatus.filter({ hasNotText: narrowPaging }).waitFor();
    const readPage = async () =>
      Number((await leafStatus.innerText()).match(/현재 구간 (\d+)/)![1]);
    const before = await readPage();
    await button(reader, '이전').click();
    assert.equal(await readPage(), before - 1);
    await button(reader, '다음').click();
    assert.equal(await readPage(), before);
    const widePaging = await leafStatus.innerText();
    await reader.setViewportSize({ width: 390, height: 844 });
    await reader.locator('.ebook[data-layout="single"]').waitFor();
    await leafStatus.filter({ hasNotText: widePaging }).waitFor();
    const mobile = await readPage();
    await chapter.focus();
    await chapter.press('ArrowLeft');
    assert.equal(await readPage(), mobile - 1);
    const resumeLink = new URL(later.citations[0]);
    resumeLink.searchParams.set('read','1');
    await standalone.setViewportSize({width:1440,height:900});
    await standalone.goto(resumeLink.href);
    await reading.locator('.ebook[data-layout="spread"]').waitFor();
    await standalone.setViewportSize({width:1250,height:1450});
    await reading.locator('.ebook[data-layout="single"]').waitFor();
    await standalone.setViewportSize({width:1440,height:900});
    await reading.locator('.ebook[data-layout="spread"]').waitFor();
    const readingStatus=reading.getByRole('navigation',{name:'전자책 본문 이동'}).getByRole('status');
    await readingStatus.filter({hasText:/현재 구간 (?:[2-9]|[1-9]\d+)(?:–\d+)? /}).waitFor();
    await button(standalone,'이전').click();
    for(const key of ['segment','offset','length']) resumeLink.searchParams.delete(key);
    await standalone.setViewportSize({width:390,height:844});
    await standalone.goto(resumeLink.href);
    await reading.locator('.ebook[data-layout="single"]').waitFor();
    await readingStatus.filter({hasText:/현재 구간 (?:[2-9]\d*|1\d+) /}).waitFor();
    assert.equal(await reading.locator('mark').count(),0);
    await setAccess('active', false);
    await standalone.reload();
    await standalone.getByRole('alert').filter({hasText:'문서 공간 접근 권한이 필요합니다.'}).waitFor();
    assert.equal(await reading.count(),0);
    await standalone.close();
    const personalOnly = await editor.context().newPage();
    await personalOnly.goto(origin);
    await personalOnly.locator('.drive-overview[data-personal-only]').waitFor();
    assert.equal(await personalOnly.locator('.drive-overview').getByRole('region',{name:'팀 드라이브'}).count(),0);
    assert.equal(await personalOnly.locator('#desktop-sidebar').getByRole('list',{name:'팀 드라이브'}).count(),0);
    await personalOnly.locator('.drive-overview').getByRole('region',{name:'개인 드라이브'}).waitFor();
    let gitlabRequests=0;
    await personalOnly.route('**/api/gitlab/**',route=>{gitlabRequests++;return route.continue()});
    await personalOnly.route('**/api/gitlab',route=>{gitlabRequests++;return route.continue()});
    await personalOnly.locator('#desktop-sidebar').getByRole('button',{name:'플러그인',exact:true}).click();
    await personalOnly.getByRole('region',{name:'GitLab',exact:true}).getByText('GitLab',{exact:true}).first().waitFor();
    await personalOnly.getByText('Apache Subversion (SVN)',{exact:true}).waitFor();
    assert.ok(gitlabRequests>0);
    assert.equal(await personalOnly.locator('#desktop-sidebar').getByRole('button',{name:'통합 검색',exact:true}).count(),0);
    assert.equal(await personalOnly.locator('#desktop-sidebar .secondary-search-tools').count(),0);
    assert.equal(await personalOnly.locator('#desktop-sidebar .language-selector').count(),0);
    await setting(personalOnly,'언어');
    await personalOnly.locator('.language-settings').getByLabel('표시 언어').selectOption('en');
    await personalOnly.getByRole('button',{name:'Back to workspace'}).click();
    await personalOnly.getByRole('heading',{name:'Plugins',exact:true}).waitFor();
    await personalOnly.getByRole('region',{name:'GitLab',exact:true}).getByText('GitLab',{exact:true}).first().waitFor();
    await personalOnly.getByText('Microsoft OneDrive',{exact:true}).first().waitFor();
    const desktopSize=personalOnly.viewportSize()!;
    for(const width of [1280,768,360]){
      await personalOnly.setViewportSize({width,height:800});
      const cards=personalOnly.locator('.plugin-directory .plugin-card');
      const widths=await cards.evaluateAll(nodes=>nodes.map(node=>node.querySelector('strong')?.parentElement?.getBoundingClientRect().width));
      assert.ok(widths.length>0 && widths.every(w=>w!==undefined&&w>=100),JSON.stringify(widths));
    }
    await personalOnly.setViewportSize(desktopSize);
    await setting(personalOnly,'Language');
    await personalOnly.locator('.language-settings').getByLabel('Display language').selectOption('ko');
    await personalOnly.getByRole('button',{name:'작업 공간으로 돌아가기'}).click();

    await personalOnly.close();
    assert.equal((await editor.request.get(origin+'/api/search?q='+encodeURIComponent('한글서적'))).status(),403);
    await assert.rejects(call('search_files',{query:'한글서적'}),{code:403});
    await reader.reload();
    assert.equal(
      (
        await editor.request.get(origin + '/api/files/' + books[1].id + '/text')
      ).status(),
      403,
    );
    assert.equal(await reader.locator('mark').count(), 0);
    await assert.rejects(call('read_file_text', { fileId: books[1].id }), {
      code: 403,
    });
    await reader.close();
    const answer = '복구 목표 시간은 장애 선언 후 37분입니다. 🧭 승인자가 복구를 시작합니다.';
    const contents = '복구 목표 시간은 몇 분인가요 ................ 4';
    const [designPdf, reportDocx] = JSON.parse(execFileSync(
      fixturePython,
      [fixture('../fixtures/work-documents.py')],
      { encoding: 'utf8' },
    )) as [string, string];
    const workSamples = [
      {
        type: 'proposal', name: '합성 재해 복구 제안서.md', mime: 'text/markdown',
        buffer: Buffer.from(['# 목차', '', contents, '', '# 복구 절차', answer].join('\n')),
        topic: '복구', question: '재해 복구 목표 시간은 몇 분인가요?',
        answer, kind: 'line', position: 6,
      },
      {
        type: 'design', name: '합성 요청 재시도 설계서.pdf', mime: 'application/pdf',
        buffer: Buffer.from(designPdf, 'base64'),
        topic: 'retry', question: 'What are the retry interval and maximum number of attempts?',
        answer: 'Retry every 12 seconds and stop after 4 attempts.', kind: 'page', position: 2,
      },
      {
        type: 'test_report', name: '합성 검증 시험 결과보고서.docx',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(reportDocx, 'base64'),
        topic: '검증', question: '연속 요청의 검증 통과 조건은 무엇인가요?',
        answer: '검증은 연속 12회 요청에서 오류가 0건일 때 통과입니다.', kind: 'paragraph', position: 3,
      },
    ] as const;
    const rootPage = await owner.context().newPage();
    await rootPage.goto(origin);
    await openTeamDrive(rootPage);
    for (const sample of workSamples) {
      const chooser = rootPage.waitForEvent('filechooser');
      await rootPage.locator('.td-create summary').click();
      await button(rootPage,'파일 올리기').click();
      await (await chooser).setFiles({
        name: sample.name, mimeType: sample.mime, buffer: sample.buffer,
      });
      await button(rootPage, sample.name + ' 미리보기').waitFor();
    }
    await button(rootPage,workSamples[2].name+' 미리보기').click();
    const docxDialog=rootPage.getByRole('dialog',{name:workSamples[2].name});
    const formattedDoc=docxDialog.frameLocator('iframe[title="DOCX 문서 서식"]');
    await formattedDoc.getByRole('cell',{name:'점검 항목'}).waitFor();
    assert.equal(await docxDialog.getByRole('button',{name:'문서 서식',exact:true}).getAttribute('aria-pressed'),'true');
    await docxDialog.getByText('1 / 2쪽',{exact:true}).waitFor();
    await docxDialog.getByRole('button',{name:'다음 쪽',exact:true}).click();
    await docxDialog.getByText('2 / 2쪽',{exact:true}).waitFor();
    await docxDialog.getByRole('button',{name:'이전 쪽',exact:true}).click();
    await docxDialog.getByText('1 / 2쪽',{exact:true}).waitFor();
    await docxDialog.getByRole('button',{name:'DOCX 확대'}).click();
    await docxDialog.getByRole('button',{name:'폭 맞춤'}).click();
    await docxDialog.getByRole('button',{name:'본문만',exact:true}).click();
    await docxDialog.locator('pre').filter({hasText:workSamples[2].answer}).waitFor();
    await docxDialog.getByRole('button',{name:'문서 서식',exact:true}).click();
    await formattedDoc.getByRole('cell',{name:'확인 결과'}).waitFor();
    await docxDialog.getByRole('button',{name:/돌아가기/}).click();
    await button(rootPage,'목록 보기').click();
    for (const sample of workSamples.slice(0,2))
      await rootPage.getByRole('checkbox',{name:sample.name+' 선택',exact:true}).check();
    const actions=rootPage.getByRole('group',{name:'선택한 항목 작업'});
    const [archive]=await Promise.all([rootPage.waitForEvent('download'),actions.getByRole('button',{name:'ZIP 다운로드'}).click()]);
    const archivePath=await archive.path();
    assert.ok(archivePath);
    const {ZipReader,Uint8ArrayReader,Uint8ArrayWriter}=await import('@zip.js/zip.js');
    const archiveReader=new ZipReader(new Uint8ArrayReader(await readFile(archivePath)),{useWebWorkers:false});
    const members=await archiveReader.getEntries();
    assert.equal(members.length,2);
    for(const sample of workSamples.slice(0,2)){
      const entry=members.find(e=>e.filename===sample.name);
      assert.ok(entry && !entry.directory);
      assert.deepEqual(Buffer.from(await entry.getData(new Uint8ArrayWriter())),sample.buffer);
    }
    await archiveReader.close();
    await actions.getByRole('button',{name:'2개 선택 해제'}).click();

    while (await extractNext(db, async (key) =>
      (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body as Readable)) {}
    while (await indexNext(db, embeddings)) {}
    while (await catalogNext(db)) {}
    const compare = async (sample: typeof workSamples[number], question: string) => {
      const result = await ownerClient.callTool({ name: 'compare_documents', arguments: {
        question, topic: sample.topic, documentType: sample.type, responseMode: 'compact',
      }});
      assert.ok(!result.isError, JSON.stringify(result.content));
      const bytes = Buffer.byteLength(JSON.stringify(result));
      assert.ok(bytes <= 5000);
      const {books} = result.structuredContent as {
        books: {title:string; fileId:string; evidence:{text:string;previewUrl:string}[]}[],
      };
      assert.deepEqual(books.map(book => book.title), [
        sample.type === 'design' ? 'Service retry design' : sample.name,
      ]);
      return { book: books[0], bytes };
    };
    const originalComparisons = new Map<string, Awaited<ReturnType<typeof compare>>>();
    for (const sample of workSamples) {
      const embed = t.mock.method(embeddings, 'embed');
      const start = performance.now();
      const cold = await compare(sample, sample.question);
      originalComparisons.set(sample.type, cold);
      const coldMs = Math.round(performance.now() - start);
      assert.equal(embed.mock.callCount(), 1);
      const warmStart = performance.now();
      const warm = await compare(sample, sample.question);
      const warmMs = Math.round(performance.now() - warmStart);
      assert.equal(embed.mock.callCount(), env.CIBO_COMPARE_CACHE === 'false' ? 2 : 1);
      embed.mock.restore();
      assert.deepEqual(warm, cold);
      t.diagnostic(`${sample.type}: cold ${coldMs}ms, warm ${warmMs}ms, ${cold.bytes} bytes`);
      const [citation] = cold.book.evidence;
      assert.equal(citation.text.trim(), sample.answer);
      const link = new URL(citation.previewUrl);
      const [segment, offset, length] = ['segment','offset','length'].map(key => Number(link.searchParams.get(key)));
      const source = await ownerClient.callTool({
        name: 'read_file_text',
        arguments: { fileId: cold.book.fileId, offset: segment, limit: 1 },
      });
      const { segments: [part] } = source.structuredContent as {
        segments: {unit:string; start:number; text:string}[],
      };
      assert.equal(part.unit, sample.kind);
      assert.equal(part.start + (sample.kind === 'line' ? Array.from(part.text).slice(0, offset).join('').split('\n').length - 1 : 0), sample.position);
      assert.equal(Array.from(part.text).slice(offset, offset+length).join(''), citation.text);
      await rootPage.goto(link.href);
      if (sample.kind === 'page') {
        await rootPage.locator('.pdf-sheet[data-page="2"] .pdf-hit').first().waitFor({timeout:8000});
        assert.equal(await rootPage.getByRole('spinbutton',{name:'페이지'}).inputValue(),'2');
      } else if (sample.kind === 'line') {
        const cited = rootPage.locator('.markdown-paper [data-citation]').filter({hasText:sample.answer});
        await cited.waitFor({state:'visible',timeout:8000});
        assert.equal(await cited.evaluate(() =>
          CSS.highlights?.get('cibo-citation')?.values().next().value?.toString()), sample.answer);
      } else {
        await rootPage.locator('.workspace-reader mark').getByText(sample.answer,{exact:true}).waitFor({timeout:8000});
      }
      await assert.rejects(call('compare_documents',{
        question:sample.question,documentType:sample.type,responseMode:'compact',
      }),{code:403});
      assert.equal((await editor.request.get(origin+'/api/files/'+cold.book.fileId+'/text')).status(),403);
    }
    const outline = await compare(workSamples[0], '복구 제안서의 목차를 보여줘');
    assert.equal(outline.book.evidence[0]?.text, contents);
    const mixedQuery = () => ownerClient.callTool({ name: 'compare_documents', arguments: {
      question: '복구 유형별 자료를 비교해 주세요.',
      includeWorkDocuments: true,
      responseMode: 'compact',
    }});
    const initialMixed = await mixedQuery();
    assert.ok(!initialMixed.isError);
    assert.equal(await materializeComparisonPassages(db), true);
    assert.deepEqual(await mixedQuery(), initialMixed);
    while (await materializeComparisonPassages(db)) {}
    assert.deepEqual(await mixedQuery(), initialMixed);
    for (const sample of workSamples) {
      assert.deepEqual(await compare(sample, sample.question), originalComparisons.get(sample.type));
    }
    assert.deepEqual(await compare(workSamples[0], '복구 제안서의 목차를 보여줘'), outline);

    const proposal = originalComparisons.get('proposal')!.book.fileId;
    const changed = await db.query(
      "UPDATE doc_artcl_txt SET srch_sctn_list='[]'::jsonb WHERE artcl_idntfr=$1 RETURNING cmp_sctn_ready, idx_stts_cd",
      [proposal],
    );
    assert.deepEqual(changed.rows[0], { cmp_sctn_ready: false, idx_stts_cd: 'pending' });
    assert.equal((await db.query('SELECT 1 FROM doc_cmp_sctn WHERE artcl_idntfr=$1', [proposal])).rowCount, 0);
    const updated = await compare(workSamples[0], workSamples[0].question);
    assert.deepEqual(updated.book.evidence, []);
    // A presentation whose file order differs from its visible slide order.
    const deck=execFileSync(fixturePython,['-c',`
import io,sys,zipfile
from PIL import Image
buf=io.BytesIO()
p='http://schemas.openxmlformats.org/presentationml/2006/main'
r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
a='http://schemas.openxmlformats.org/drawingml/2006/main'
rels='http://schemas.openxmlformats.org/package/2006/relationships'
with zipfile.ZipFile(buf,'w') as z:
    z.writestr('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')
    z.writestr('ppt/presentation.xml',f'<p:presentation xmlns:p="{p}" xmlns:r="{r}"><p:sldIdLst><p:sldId id="256" r:id="b"/><p:sldId id="257" r:id="a"/><p:sldId id="258" r:id="c"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>')
    z.writestr('ppt/_rels/presentation.xml.rels',f'<Relationships xmlns="{rels}">'+''.join(f'<Relationship Id="{key}" Type="{r}/slide" Target="slides/slide{i}.xml"/>' for i,key in enumerate('abc',1))+'</Relationships>')
    cover=io.BytesIO()
    Image.new('RGB',(320,180),'#19345F').save(cover,'JPEG')
    z.writestr('docProps/thumbnail.jpeg',cover.getvalue())
    for i,text in enumerate(['공유 결론','발표 개요','숨긴 본문'],1):
        z.writestr(f'ppt/slides/slide{i}.xml',f'''<p:sld xmlns:p="{p}" xmlns:a="{a}" show="{int(i!=3)}"><p:cSld>
          <p:bg><p:bgPr><a:solidFill><a:srgbClr val="19345F"/></a:solidFill></p:bgPr></p:bg>
          <p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="960000" y="1828800"/><a:ext cx="9144000" cy="2000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
          <p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="4800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>{text}</a:t></a:r></a:p></p:txBody>
          </p:sp></p:spTree></p:cSld></p:sld>''')
sys.stdout.buffer.write(buf.getvalue())
`]);
    await rootPage.goto(origin);
    await openTeamDrive(rootPage);
    await button(rootPage,'목록 보기').click();
    const deckName='외부 공유 시험.pptx';
    await rootPage.getByLabel('업로드할 파일',{exact:true}).setInputFiles({
      name:deckName,mimeType:'application/vnd.openxmlformats-officedocument.presentationml.presentation',buffer:deck,
    });
    const deckRow=rootPage.getByRole('row').filter({hasText:deckName});
    await deckRow.locator('.document-format-icon').getByText('PPTX').waitFor();
    assert.equal(await deckRow.evaluate(row=>row.getBoundingClientRect().height),56);
    await button(rootPage,'격자 보기').click();
    const deckCard=rootPage.locator('.file-grid-card').filter({hasText:deckName});
    await deckCard.locator('.document-format-icon').getByText('PPTX').waitFor();
    await button(rootPage,deckName+' 작업').click();
    await button(rootPage,'상세정보').click();
    const inspector=rootPage.getByRole('complementary',{name:'선택 세부 정보'});
    await inspector.locator('.document-format-icon').getByText('PPTX').waitFor();
    await inspector.getByRole('button',{name:'세부 정보 닫기'}).click();
    await button(rootPage,'목록 보기').click();
    while (await extractNext(db, async key =>
      (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable)) {}
    while (await thumbnailNext(db, async key =>
      (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable)) {}
    await button(rootPage,'목록 새로고침').click();
    await deckRow.locator('.file-table-thumb img').evaluate((img:HTMLImageElement)=>img.decode());
    await button(rootPage,deckName+' 미리보기').click();
    const slideFrame=rootPage.frameLocator('iframe[title="PPTX 슬라이드"]');
    await slideFrame.getByText('발표 개요',{exact:true}).first().waitFor({timeout:7000});
    await button(rootPage,'다음 슬라이드').click();
    await slideFrame.getByText('공유 결론',{exact:true}).first().waitFor({timeout:5000});
    await rootPage.getByRole('group',{name:'슬라이드 이동'}).getByText('2 / 2').waitFor({timeout:5000});
    assert.ok(await button(rootPage,'다음 슬라이드').isDisabled());
    await button(rootPage,'문서 보기 방식').click();
    await button(rootPage,'본문·출처').click();
    const slides=rootPage.locator('.source-sections article');
    await slides.first().waitFor();
    assert.deepEqual(await slides.locator('pre').allTextContents(),['발표 개요','공유 결론']);
    await rootPage.keyboard.press('Escape');
    await button(rootPage,deckName+' 작업').click();
    await button(rootPage,'외부 공유').click();
    const shareDialog=rootPage.getByRole('dialog',{name:'외부 공유',exact:true});
    await shareDialog.getByLabel('만료 시각').fill('14:30');
    await shareDialog.getByRole('button',{name:'링크 만들기'}).click();
    const address=shareDialog.getByLabel('외부 공유 주소');
    const visitor=await browser.newPage({locale:'ko-KR'});
    visitor.setDefaultTimeout(8000);

    await visitor.goto(await address.inputValue());
    await visitor.getByText(/슬라이드 1.*발표 개요.*슬라이드 2.*공유 결론/s).waitFor();
    assert.equal(await visitor.getByRole('button',{name:'원본 다운로드'}).count(),0);
    await visitor.getByRole('combobox',{name:'표시 언어'}).selectOption('en');
    await visitor.getByRole('combobox',{name:'Display language'}).waitFor();
    await visitor.getByText(/Read only/).waitFor();
    await visitor.getByText(/슬라이드 1.*발표 개요.*슬라이드 2.*공유 결론/s).waitFor();
    await visitor.getByRole('combobox',{name:'Display language'}).selectOption('ko');
    await visitor.getByRole('combobox',{name:'표시 언어'}).waitFor();

    await button(rootPage,'접근 이력 새로고침').click();
    await shareDialog.getByText('접근 이력 · 최근 1건').click();
    await shareDialog.getByText('열람 요청 · 허용').waitFor();
    await button(rootPage,'공유 취소').click();
    await shareDialog.getByText('공유를 취소했습니다.').waitFor();
    await visitor.reload();
    await visitor.getByText(/공유가 종료/).waitFor();
    await shareDialog.getByLabel('원본 다운로드 허용').check();
    await button(rootPage,'링크 만들기').click();
    await visitor.goto(await address.inputValue());
    const [downloadedDeck]=await Promise.all([visitor.waitForEvent('download'),button(visitor,'원본 다운로드').click()]);
    assert.deepEqual(await readFile(await downloadedDeck.path()),deck);
    await visitor.close();
    await button(rootPage,'외부 공유 닫기').click();
    await rootPage.close();
  },
);
