import {checkUploadBatch} from './upload-batch.fixture.test.js';
import { Readable } from 'node:stream';
import { ImapFlow } from 'imapflow';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import {sealSecret} from '../../../scripts/recovery/storage.mjs';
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

  const parentReference = (id: string, path?: string) => ({ id, driveId: 'fixture-drive', path });
  const folder = (id: string, name: string, parent?: string, path?: string) => ({
    id, name, folder: {}, eTag:'"' + id + '-metadata"', cTag:'"' + id + '-revision"', parentReference: parent ? parentReference(parent, path) : undefined,
  });
  const file = (id: string, name: string, parent: string, path?: string) => ({
    id, name, eTag:'"' + id + '-revision"', file: { mimeType: name.endsWith('.png') ? 'image/png' : 'text/plain' }, size: 7,
    createdDateTime: '2026-12-05T08:00:00Z', lastModifiedDateTime: '2026-12-06T09:00:00Z',
    parentReference: parentReference(parent, path), webUrl: 'https://onedrive.live.com/?id=' + id,
  });
  const items = new Map<string, ReturnType<typeof folder> | ReturnType<typeof file>>([
    ['root', folder('root', 'OneDrive')], ['chosen', folder('chosen', '문서', 'root', '/drive/root:')],
    ['other', folder('other', '범위 밖', 'root')], ['inside', file('inside', 'budget-personal.txt', 'chosen')],
    ['nested', folder('nested', '하위 폴더', 'chosen')],
    ['provider-only', file('provider-only', 'budget-provider-only.txt', 'nested')],
    ['second', folder('second', '보관', 'root')], ['second-file', file('second-file', 'budget-photo.png', 'second')],
    ['excluded', file('excluded', 'budget-outside.txt', 'other')],
    ['protected-parent', folder('protected-parent','연결 상위 폴더','chosen')],
    ['protected-child', folder('protected-child','연결된 하위 폴더','protected-parent')],
    ['trash-second',file('trash-second','second-trash.txt','chosen')],
    ['trash-denied',file('trash-denied','denied-trash.txt','chosen')],
    ['far-folder', folder('far-folder', '문서 Archive', 'root', '/drive/root:')],
    ['far-file', file('far-file', 'budget-far.txt', 'far-folder', '/drive/root:/'+encodeURIComponent('문서 Archive'))],
    ['wrong-ancestor', file('wrong-ancestor', 'budget-wrong-ancestor.txt', 'other', '/drive/root:/'+encodeURIComponent('문서'))],
  ]);
  const docxType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const python=process.env.CIBO_EXTRACT_PYTHON || fileURLToPath(new URL('../extraction/.venv/bin/python',import.meta.url));
  const docx=Buffer.from(JSON.parse(execFileSync(python,[fileURLToPath(new URL('../fixtures/work-documents.py',import.meta.url))],{encoding:'utf8'}))[1],'base64');
  items.set('word-sample',{...file('word-sample','쪽 구분.docx','chosen'),file:{mimeType:docxType},size:docx.length});
  const trashed: string[] = [];
  const recycleBin = new Set<string>();
  let uploaded = false, attempts = 0, farFolderReads = 0, uploadAttempts = 0;
  let holdIndex: Promise<void> | undefined;
  let omitProviderOnly = false;
  let holdFreshNested: Promise<void> | undefined;
  let watchColdParent = false;
  let holdTailPage: Promise<void> | undefined;
  const tailItemReads: string[] = [];
  const warmReadOrder: string[] = [];
  const prefetched = new EventEmitter();
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'westus21-mediap.svc.ms' || url.hostname === 'my.microsoftpersonalcontent.com') {
      assert.equal(new Headers(init?.headers).has('Authorization'), false);
      assert.equal(init?.redirect, 'error');
      return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHV8AAAAASUVORK5CYII=', 'base64'),
        { headers: { 'Content-Type': 'image/png' } });
    }
    if (url.origin === 'https://login.microsoftonline.com') {
      attempts++;
      const body = init?.body as URLSearchParams;
      if(body.get('code')==='read-code'){
        assert.match(body.get('scope')!,/Files\.Read$/);
        return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:3600,scope:'Files.Read'});
      }
      assert.equal(body.get('code'), 'fixture-code');
      assert.ok(body.get('code_verifier'));
      return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope:'Files.ReadWrite' });
    }
    assert.equal(url.origin, 'https://graph.microsoft.com');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-access');
    const path = decodeURIComponent(url.pathname);
    if (path === '/v1.0/me/drive') return Response.json({id:'fixture-drive',driveType:'personal'});
    if (url.searchParams.get('includeDeletedItems') === 'true') {
      const target = path.split('/').at(-1)!;
      if (recycleBin.has(target)) return Response.json({id:target,deleted:{state:'deleted'}});
      return items.has(target) ? Response.json({id:target}) : Response.json({}, {status:404});
    }
    if(init?.method==='PATCH'){
      const edited=items.get('edit-sample')!;
      assert.ok(path.endsWith('/items/edit-sample'));
      assert.equal(new Headers(init.headers).get('If-Match'),edited.eTag);
      const change=JSON.parse(String(init.body));
      const updated={...edited,name:change.name??edited.name,parentReference:change.parentReference?parentReference(change.parentReference.id):edited.parentReference};
      items.set('edit-sample',updated);return Response.json(updated);
    }
    if (init?.method === 'DELETE') {
      const target = path.split('/').at(-1)!;
      assert.ok(['uploaded','trash-second','trash-denied','created-folder'].includes(target));
      assert.equal(new Headers(init.headers).get('If-Match'), '"' + target + '-revision"');
      if (target === 'trash-denied') return Response.json({}, {status:403});
      trashed.push(target);
      recycleBin.add(target);
      items.delete(target);
      return new Response(null,{status:204});
    }
    if (init?.method === 'POST' && path === '/v1.0/me/drive/items/chosen/children') {
      const body = JSON.parse(await new Response(init.body).text());
      assert.deepEqual(body,{name:'새 테스트 폴더',folder:{},'@microsoft.graph.conflictBehavior':'fail'});
      const created = folder('created-folder',body.name,'chosen');
      items.set(created.id,created);
      return Response.json(created,{status:201});
    }
    if (path === '/v1.0/me/drive/root') return Response.json(items.get('root'));
    if (path.endsWith('/children')) {
      const id = path.split('/').at(-2);
      const value = [...items.values()].filter((item) => item.parentReference?.id === id);
      if (id === 'nested' && holdTailPage) {
        await holdTailPage;
        return Response.json({ value: value.filter(item => item.id !== 'tail-old-17') });
      }
      if (id === 'chosen' && items.has('fresh-overflow')) {
        if (url.searchParams.get('$skiptoken') === 'second-page')
          return Response.json({ value: [items.get('fresh-overflow')] });
        const filler = Array.from({ length: 60 }, (_, index) => file('filler-' + index, 'filler-' + index + '.txt', 'chosen'));
        return Response.json({
          value: [...value.filter(item => item.id !== 'fresh-overflow'), ...filler].slice(0, 60),
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/items/chosen/children?$skiptoken=second-page',
        });
      }
      return Response.json({ value });
    }
    if (path.includes('/chosen/search(')) {
      await holdIndex;
      // The server must discard results outside the selected subtree even if a provider returns them.
      return Response.json({ value: [
        ...(!omitProviderOnly ? [items.get('provider-only')] : []),
        items.get('inside'), items.get('excluded'), items.get('far-file'), items.get('wrong-ancestor'),
        file('throttled', 'budget-unverified.txt', 'chosen'),
      ] });
    }
    if (path.includes('/second/search(')) return Response.json({ value: [items.get('second-file')] });
    if(path==='/v1.0/me/drive/items/word-sample/content')return new Response(docx,{headers:{'Content-Type':docxType}});
    if (path === '/v1.0/me/drive/items/second-file/content')
      return new Response(null, { status: 302, headers: { Location: 'https://my.microsoftpersonalcontent.com/preview' } });
    if (path.startsWith('/v1.0/me/drive/items/second-file/thumbnails/'))
      return new Response(null, { status: 302, headers: { Location: 'https://westus21-mediap.svc.ms/thumbnail' } });
    if (path.startsWith('/v1.0/me/drive/items/inside/thumbnails/'))
      return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/invalid-thumbnail' } });
    if (path.endsWith('/items/throttled')) return Response.json({}, { status: 429 });
    if (path === '/v1.0/me/drive/items/chosen:/uploaded.txt:/content') {
      assert.equal(init?.method,'PUT');
      assert.equal(url.searchParams.get('@microsoft.graph.conflictBehavior'),'fail');
      assert.equal(await new Response(init?.body).text(), 'fixture upload');
      if (++uploadAttempts === 1) return Response.json({}, {status:503});
      const added = file('uploaded', 'uploaded.txt', 'chosen');
      items.set(added.id, added);
      uploaded = true;
      return Response.json(added, { status: 201 });
    }
    if (path === '/v1.0/me/drive/items/nested:/budget-fresh-nested.txt:/content' ||
        path === '/v1.0/me/drive/items/chosen:/budget-fresh-overflow.txt:/content' ||
        path === '/v1.0/me/drive/items/nested:/budget-tail-new.txt:/content') {
      assert.equal(init?.method, 'PUT');
      const nested = path.includes('nested:/');
      const added = path.includes('budget-tail-new') ? file('tail-new', 'budget-tail-new.txt', 'nested')
        : nested ? file('fresh-nested', 'budget-fresh-nested.txt', 'nested',
        '/drive/root:/'+encodeURIComponent('문서'.normalize('NFD'))+'/'+encodeURIComponent('하위 폴더'))
        : file('fresh-overflow', 'budget-fresh-overflow.txt', 'chosen');
      items.set(added.id, added);
      return Response.json(added, { status: 201 });
    }
    if (path.endsWith('/items/far-folder')) farFolderReads++;
    if (path.endsWith('/items/fresh-nested')) await holdFreshNested;
    if (watchColdParent && path.endsWith('/items/nested')) prefetched.emit('cold-parent');
    if (omitProviderOnly && path.endsWith('/items/nested')) warmReadOrder.push('parent');
    if (omitProviderOnly && path.endsWith('/items/provider-only')) {
      warmReadOrder.push('candidate');
      prefetched.emit('read');
    }
    const itemId = path.split('/').at(-1)!;
    if (itemId.startsWith('tail-old-')) tailItemReads.push(itemId);
    const found = items.get(itemId);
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
  const owner = await browser.newContext({locale:'ko-KR'});
  const other = await browser.newContext({locale:'ko-KR'});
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
  const teamUploads: string[] = [];
  await page.route(url => url.pathname === '/api/files' && url.searchParams.has('name'), async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'POST') return route.continue();
    assert.equal(url.searchParams.get('parent'), root.id);
    const name = url.searchParams.get('name')!;
    const fail = name === 'retry-team.txt' && !teamUploads.includes(name);
    teamUploads.push(name);
    await route.fulfill(fail ? {status:503,json:{error:'시험 업로드 실패'}} : {status:201,json:{id:randomUUID()}});
  });
  await page.getByRole('button',{name:'파일 올리기',exact:true}).click();
  const uploadDialog = page.getByRole('dialog',{name:'업로드 위치 선택'});
  await uploadDialog.getByRole('button',{name:'OCI',exact:true}).click();
  await uploadDialog.locator('input[type=file]').setInputFiles(['sent-team.txt','retry-team.txt'].map(name =>
    ({name,mimeType:'text/plain',buffer:Buffer.from(name)})));
  const teamFailure = uploadDialog.getByRole('alert');
  await teamFailure.getByText('파일 · retry-team.txt',{exact:true}).waitFor();
  await teamFailure.getByText('대상 위치 · OCI',{exact:true}).waitFor();
  await uploadDialog.getByRole('button',{name:'다시 시도',exact:true}).click();
  await uploadDialog.waitFor({state:'hidden'});
  assert.deepEqual(teamUploads,['sent-team.txt','retry-team.txt','retry-team.txt']);
  await nav.getByRole('button', { name:'플러그인', exact:true }).click();
  await page.getByRole('button',{name:'둘러보기',exact:true}).waitFor();
  await page.locator('.plugin-card').getByText('Microsoft OneDrive',{exact:true}).waitFor();
  const mockConnect=t.mock.method(ImapFlow.prototype,'connect',async()=>{});
  const mockClose=t.mock.method(ImapFlow.prototype,'close',()=>{});
  const mockList=t.mock.method(ImapFlow.prototype,'list',async()=>[{path:'INBOX',flags:new Set()}]);
  let mailUidValidity=12n;
  const mockLock=t.mock.method(ImapFlow.prototype,'getMailboxLock',async function(this:ImapFlow,folder:string,opts:{readOnly:boolean}){
    assert.equal(folder,'INBOX');assert.equal(opts.readOnly,true);
    Object.assign(this,{mailbox:{uidValidity:mailUidValidity}});
    return {release(){}};
  });
  const mockSearch=t.mock.method(ImapFlow.prototype,'search',async(criteria)=>{assert.equal(criteria.text,'납기');return [7]});
  const envelope={messageId:'<fixture-mail@example.test>',subject:'납기 안내',from:[{address:'notice@example.test'}],date:new Date('2026-12-04')};
  let rawMail=Buffer.from('Content-Type: text/plain; charset=utf-8\r\n\r\n납기는 12월 9일입니다.');
  const mockHeaders=t.mock.method(ImapFlow.prototype,'fetchAll',async()=>[{uid:7,envelope}]);
  let actualEnvelope=envelope;
  let withAttachment=false;
  const mockRead=t.mock.method(ImapFlow.prototype,'fetchOne',async(_uid,query)=>{
    if (!query.source) return {size:withAttachment?10*1024*1024:rawMail.length,envelope:actualEnvelope,
      bodyStructure:withAttachment?{type:'multipart/mixed',childNodes:[
        {type:'text/html',part:'1'},
        {type:'text/plain',part:'2',disposition:'attachment',dispositionParameters:{filename:'내역.txt'}},
      ]}:undefined};
    assert.equal(withAttachment,false);
    assert.equal(query.source,true);
    return {source:rawMail,envelope:actualEnvelope};
  });
  const mockBodyDownload=t.mock.method(ImapFlow.prototype,'download',async(uid,part,options)=>{
    assert.equal(uid,7);assert.equal(options.uid,true);
    if(part==='2')return {content:Readable.from([Buffer.from('첨부 내역 원문')])};
    assert.equal(part,'1');
    return {content:Readable.from([Buffer.from('<p>첨부가 큰 메일의 본문</p>')])};
  });
  const mailUrl=origin+'/api/personal-mail';
  const originHeader={Origin:origin};
  for (const logo of ['/providers/naver-mail.png','/providers/bizbee-mail.png']) {
    assert.equal(await page.locator('img[src="'+logo+'"]').evaluate(async (image:HTMLImageElement)=>{
      await image.decode();return image.naturalWidth;
    }),32);
  }
  const naverConnect = page.getByRole('button',{name:'네이버 메일 연결',exact:true});
  const mailDialog = page.getByRole('dialog',{name:'네이버 메일',exact:true});
  await naverConnect.click();
  await mailDialog.getByRole('button',{name:'닫기',exact:true}).press('Escape');
  await naverConnect.and(page.locator(':focus')).waitFor();
  await naverConnect.click();
  await mailDialog.getByLabel('메일 주소',{exact:true}).fill('sample@naver.com');
  await mailDialog.getByLabel('애플리케이션 비밀번호',{exact:true}).fill('fixture-not-a-secret');
  await mailDialog.getByRole('button',{name:'연결 저장',exact:true}).click();
  await page.getByText('네이버 메일에 연결했습니다.',{exact:true}).waitFor();
  await page.getByRole('button',{name:/^네이버 메일 .* 설정$/}).click();
  async function verifyDisconnectAlignment() {
    const disconnectActions=page.getByRole('button',{name:/^(삭제|계정 연결 해제)$/});
    await disconnectActions.first().waitFor();
    const originalViewport=page.viewportSize()!;
    for (const width of [1440,420]) {
      await page.setViewportSize({width,height:900});
      const alignment=await disconnectActions.evaluateAll(buttons=>buttons.map(button=>{
        const card=button.closest('.plugin-card')!;
        const switchRow=card.querySelector('.setting-switch-row');
        const action=button.getBoundingClientRect();
        const style=getComputedStyle(card);
        return {
          rightGap:card.getBoundingClientRect().right-action.right,
          inset:parseFloat(style.paddingRight)+parseFloat(style.borderRightWidth),
          visibleOnRow:action.left>=card.getBoundingClientRect().left && action.right<=card.getBoundingClientRect().right+1,
          aboveSwitch:!switchRow || action.bottom<=switchRow.getBoundingClientRect().top,
        };
      }));
      assert.equal(alignment.length,1);
      assert.ok(alignment.every(({rightGap,inset,visibleOnRow,aboveSwitch})=>
        visibleOnRow && aboveSwitch && (width<760 || Math.abs(rightGap-inset)<=1)));
    }
    await page.setViewportSize(originalViewport);
  }
  await verifyDisconnectAlignment();
  const [mailConnection]=((await (await owner.request.get(mailUrl)).json()).connections);
  assert.equal(mailConnection.mcpEnabled,false);
  assert.equal(JSON.stringify(mailConnection).includes('password'),false);
  assert.equal(((await (await other.request.get(mailUrl)).json()).connections).length,0);
  const args={connectionId:mailConnection.id,folder:'INBOX',uid:7,uidValidity:'12'};
  assert.equal((await other.request.post(mailUrl+'/read',{headers:originHeader,data:args})).status(),404);
  assert.equal((await owner.request.post(mailUrl+'/read',{headers:originHeader,data:{...args,uidValidity:'11'}})).status(),409);
  assert.equal(await page.getByRole('button',{name:'메일 검색',exact:true}).count(),0);

  const mcpToken=await (await owner.request.post(origin+'/api/mcp-tokens',{headers:originHeader,data:{name:'mail-test'}})).json();
  const mailClient=new Client({name:'mail-fixture',version:'1.0.0'});
  await mailClient.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+mcpToken.token}},
  }));
  try {
    const list=async()=>((await mailClient.callTool({name:'list_mail_accounts'})).structuredContent as {connections:unknown[]}).connections;
    assert.equal((await list()).length,0);
    const toggle=page.getByRole('switch',{name:'내 Cibo Drive MCP 앱에서 메일 열람 허용'});
    await toggle.click();
    await toggle.and(page.locator(':enabled:checked')).waitFor();
    assert.equal((await list()).length,1);
    const hit=await mailClient.callTool({name:'search_mail',arguments:{connectionId:mailConnection.id,query:'납기'}});
    assert.equal((hit.structuredContent as {totalMatches:number}).totalMatches,1);
    const read=await mailClient.callTool({name:'read_mail',arguments:args});
    assert.match((read.structuredContent as {text:string}).text,/납기는 12월 9일입니다/);
    mailUidValidity=0n;
    const naverHit=await mailClient.callTool({name:'search_mail',arguments:{connectionId:mailConnection.id,query:'납기'}});
    const naverResult=naverHit.structuredContent as {uidValidity:string;messages:{messageRef:string}[]};
    assert.equal(naverResult.uidValidity,'0');
    const readZero={...args,uidValidity:'0',messageRef:naverResult.messages[0].messageRef};
    assert.equal((await mailClient.callTool({name:'read_mail',arguments:{...args,uidValidity:'0'}})).isError,true);
    const naverRead=await mailClient.callTool({name:'read_mail',arguments:readZero});
    assert.match((naverRead.structuredContent as {text:string}).text,/납기는 12월 9일입니다/);
    actualEnvelope={...envelope,messageId:'<reused-uid@example.test>'};
    assert.equal((await mailClient.callTool({name:'read_mail',arguments:readZero})).isError,true);
    actualEnvelope=envelope;
    rawMail=Buffer.from('Content-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>HTML 회의 안내</p>\r\n--fixture--\r\n');
    const fallback=await mailClient.callTool({name:'read_mail',arguments:readZero});
    assert.match((fallback.structuredContent as {text:string}).text,/HTML 회의 안내/);
    withAttachment=true;
    const large=await mailClient.callTool({name:'read_mail',arguments:readZero});
    assert.equal(large.isError,undefined);
    assert.match((large.structuredContent as {text:string}).text,/첨부가 큰 메일의 본문/);
    assert.deepEqual((large.structuredContent as {attachments:string[]}).attachments,['내역.txt']);
    const file=(large.structuredContent as any).attachmentFiles[0];
    const readAttachment=(override={})=>mailClient.callTool({name:'read_mail_attachment',arguments:{...readZero,attachmentId:file.attachmentId,...override}});
    assert.equal((await readAttachment()).isError,true);
    const attachmentSwitch=page.getByRole('switch',{name:'첨부파일 읽기 허용'});
    await attachmentSwitch.click();
    await attachmentSwitch.and(page.locator(':enabled:checked')).waitFor();
    assert.equal((await readAttachment({attachmentId:'0'.repeat(64)})).isError,true);
    assert.equal((await readAttachment({messageRef:'0'.repeat(64)})).isError,true);
    const attachment=await readAttachment();
    assert.equal(attachment.isError,undefined,JSON.stringify(attachment.structuredContent));
    assert.equal((attachment.structuredContent as any).sections[0].text,'첨부 내역 원문');
    withAttachment=false;
    rawMail=Buffer.from('Content-Type: multipart/mixed; boundary="abc"\r\n\r\n--abc\r\nContent-Type: text/plain\r\n\r\nbody\r\n--abc\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.docx"\r\nContent-Transfer-Encoding: base64\r\n\r\n'+docx.toString('base64')+'\r\n--abc--\r\n');
    const fallbackRead=await mailClient.callTool({name:'read_mail',arguments:readZero});
    const office=await readAttachment({attachmentId:(fallbackRead.structuredContent as any).attachmentFiles[0].attachmentId});
    assert.ok((office.structuredContent as any).sections[0].text);
    await attachmentSwitch.click();
    await attachmentSwitch.and(page.locator(':enabled:not(:checked)')).waitFor();
    assert.equal((await readAttachment()).isError,true);
    withAttachment=false;
    mailUidValidity=12n;
    await toggle.click();
    await toggle.and(page.locator(':enabled:not(:checked)')).waitFor();
    assert.equal((await list()).length,0);
    assert.equal((await mailClient.callTool({name:'read_mail',arguments:args})).isError,true);
    const biz=await (await owner.request.post(mailUrl,{headers:originHeader,data:{provider:'bizbee',address:'owner@example.test',password:'fixture-only'}})).json();
    const patch=(path:string,enabled:boolean)=>owner.request.patch(mailUrl+'/'+biz.id+path,{headers:originHeader,data:{enabled}});
    assert.equal((await patch('/attachments',true)).status(),403);
    assert.equal((await patch('',true)).status(),200);
    assert.equal((await patch('/attachments',true)).status(),200);
    const bizArgs={...args,connectionId:biz.id};
    rawMail=Buffer.from('Content-Type: multipart/mixed; boundary="xyz"\r\n\r\n'+['first','second'].map(v=>'--xyz\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="same.txt"\r\n\r\n'+v+'\r\n').join('')+'--xyz--\r\n');
    const bizMsg=await mailClient.callTool({name:'read_mail',arguments:bizArgs});
    const ids=(bizMsg.structuredContent as any).attachmentFiles.map((f:any)=>f.attachmentId);
    assert.equal(ids.length,2);
    assert.notEqual(ids[0],ids[1]);
    const readBiz=()=>mailClient.callTool({name:'read_mail_attachment',arguments:{...bizArgs,attachmentId:ids[1]}});
    assert.equal((await readBiz()).structuredContent?.sections[0].text,'second');
    assert.equal((await patch('',false)).status(),200);
    assert.equal((await patch('',true)).status(),200);
    assert.equal((await readBiz()).isError,true);
    await owner.request.delete(mailUrl+'/'+biz.id,{headers:originHeader});
  } finally {await mailClient.close()}
  await page.getByRole('button',{name:'삭제',exact:true}).click();
  await page.getByRole('button',{name:'삭제 확인',exact:true}).click();
  await page.getByText('메일 연결을 삭제했습니다.',{exact:true}).waitFor();
  for(const stub of [mockConnect,mockClose,mockList,mockLock,mockSearch,mockHeaders,mockRead,mockBodyDownload])stub.mock.restore();

  await page.getByRole('button',{name:'내 연결',exact:true}).click();
  await page.getByText('연결된 OneDrive 계정이 없습니다.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'둘러보기',exact:true}).click();
  await page.getByRole('button', { name:'Microsoft OneDrive 연결', exact:true }).click();
  const oneDriveDialog = page.getByRole('dialog',{name:'Microsoft OneDrive',exact:true});
  const connectOneDrive = oneDriveDialog.getByRole('button',{name:'연결',exact:true});
  assert.ok(await connectOneDrive.evaluate(button=>button.getBoundingClientRect().top-button.previousElementSibling!.getBoundingClientRect().bottom>=12));
  await oneDriveDialog.getByRole('link',{name:/OneDrive 계정 열기/}).waitFor();
  const writeChoice=oneDriveDialog.getByRole('checkbox',{name:/쓰기 권한 요청/});
  assert.equal(await writeChoice.isChecked(),false);
  await writeChoice.check();
  await connectOneDrive.click();
  await page.getByText('OneDrive가 연결됐습니다. 사용할 폴더를 선택하세요.').waitFor();
  await page.getByRole('button',{name:/^OneDrive .* 설정$/}).click();
  await verifyDisconnectAlignment();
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
  await page.getByRole('button', { name:'budget-personal.txt',exact:true }).waitFor();
  await page.getByRole('button',{name:'하위 폴더',exact:true}).click();
  await page.getByRole('button',{name:'budget-provider-only.txt',exact:true}).waitFor();
  await page.locator('.personal-path .td-drive-trigger').click();
  const revisit=page.waitForResponse(r=>r.url().includes('/folder?')&&r.request().headers()['x-cibo-folder-preview']==='1',{timeout:5000});
  await page.getByRole('option',{name:/OneDrive · 문서/}).click();
  assert.equal((await revisit).headers()['x-cibo-folder-access'],'verified');
  await page.getByRole('button',{name:'budget-personal.txt',exact:true}).waitFor();
  await db.query('ALTER TABLE personal_drive_connection DROP COLUMN additional_roots, DROP COLUMN recent_uploads, DROP COLUMN recent_trash');
  await migrate(db);
  const labelApi=origin+'/api/labels';
  const tag=await (await owner.request.post(labelApi,{headers:{Origin:origin},data:{label:{name:'개발',color:'green',description:'',aliases:[],inherit:true}}})).json();
  const labelScope='?provider=onedrive&drive='+id+'&root=chosen&item=';
  const assigned=await owner.request.put(labelApi+'/assignment'+labelScope+'nested',{headers:{Origin:origin},data:{id:tag.id,revision:1,assigned:true}});
  assert.equal(assigned.status(),200,await assigned.text());
  assert.equal((await (await owner.request.get(labelApi+labelScope+'provider-only')).json()).labels[0].inherited,true);
  assert.equal((await owner.request.get(labelApi+labelScope+'wrong-ancestor')).status(),404);
  const multi=await owner.request.post(labelApi+'/batch'+labelScope+'chosen',{headers:{Origin:origin},data:{items:['inside','nested'],labels:[{id:tag.id,revision:1}]}});
  assert.equal(multi.status(),200,await multi.text());
  assert.equal((await multi.json()).added,1);
  assert.equal((await owner.request.delete(labelApi+'/'+tag.id,{headers:{Origin:origin},data:{revision:1}})).status(),200);
  assert.equal((await db.query('SELECT count(*)::int n FROM personal_item_label')).rows[0].n,0);
  const opened = await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=inside', { maxRedirects:0 });
  assert.equal(opened.status(), 303);
  assert.equal(opened.headers().location,'https://onedrive.live.com/?id=inside');
  await page.getByRole('button',{name:'쪽 구분.docx',exact:true}).click();
  const wordDialog=page.getByRole('dialog',{name:'쪽 구분.docx 미리보기'});
  await wordDialog.getByText('1 / 2쪽',{exact:true}).waitFor();
  await wordDialog.getByRole('button',{name:'다음 쪽',exact:true}).click();
  await wordDialog.getByText('2 / 2쪽',{exact:true}).waitFor();
  await wordDialog.getByRole('button',{name:'미리보기 닫기',exact:true}).click();
  const download=await owner.request.get(origin+'/api/personal-drives/'+id+'/download?root=chosen&item=word-sample');
  assert.equal(download.status(),200);
  assert.match(download.headers()['content-disposition'],/^attachment/);
  assert.deepEqual(await download.body(),docx);
  const outside = await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=excluded', { maxRedirects:0 });
  assert.equal(outside.status(), 404);
  const forbiddenPreview = await owner.request.get(origin + '/api/personal-drives/' + id + '/folder?root=chosen&folder=other',{headers:{'X-Cibo-Folder-Preview':'1'}});
  assert.equal(forbiddenPreview.status(),404);
  assert.equal(forbiddenPreview.headers()['x-cibo-folder-access'],undefined);

  await checkUploadBatch(page, '파일 업로드', 'personal-drives/' + id + '/upload');
  await page.getByLabel('파일 업로드').setInputFiles({ name:'uploaded.txt', mimeType:'text/plain', buffer:Buffer.from('fixture upload') });
  const failedUpload = page.getByRole('alert').filter({hasText:'업로드 실패'});
  await failedUpload.getByText('파일 · uploaded.txt').waitFor();
  await failedUpload.getByText('대상 위치 · OneDrive / 문서').waitFor();
  assert.equal(uploaded, false);
  await failedUpload.locator('..').getByRole('button', {name:'다시 시도',exact:true}).click();
  await page.getByRole('button', { name:'uploaded.txt',exact:true }).waitFor();
  assert.equal(uploadAttempts, 2);
  assert.equal(await failedUpload.count(), 0);
  await page.getByRole('status').filter({hasText:'1개 파일을 업로드했습니다.'}).waitFor();
  assert.equal(uploaded, true);
  const deniedUpload = await owner.request.post(origin + '/api/personal-drives/' + id + '/upload?folder=other&name=test.txt', {
    headers: { Origin: origin, 'Content-Type':'application/octet-stream' }, data:Buffer.from('illegal'),
  });
  assert.equal(deniedUpload.status(),404);
  items.set('edit-sample',file('edit-sample','편집 시험.txt','chosen'));
  const changeUrl=origin+'/api/personal-drives/'+id+'/file-change?root=chosen&item=edit-sample';
  const writeHeaders={Origin:origin,'If-Match':'"edit-sample-revision"'};
  assert.equal((await other.request.post(changeUrl,{headers:writeHeaders,data:{name:'거부.txt'}})).status(),404);
  assert.equal((await owner.request.post(changeUrl,{headers:{...writeHeaders,'If-Match':'"old"'},data:{name:'거부.txt'}})).status(),409);
  assert.equal((await owner.request.post(changeUrl,{headers:writeHeaders,data:{parent:'other'}})).status(),404);
  assert.equal((await owner.request.post(changeUrl,{headers:writeHeaders,data:{name:'변경.txt'}})).status(),204);
  assert.equal(items.get('edit-sample')!.name,'변경.txt');
  assert.equal((await owner.request.post(changeUrl,{headers:writeHeaders,data:{parent:'nested'}})).status(),204);
  assert.equal(items.get('edit-sample')!.parentReference!.id,'nested');
  items.delete('edit-sample');
  const scoped=await owner.request.get(origin+'/api/personal-drives/search?'+new URLSearchParams({q:'budget',connection:id,root:'chosen'}));
  assert.equal(scoped.status(),200);
  const scopedHits=(await scoped.json()).results;
  assert.ok(scopedHits.length>0 && scopedHits.every((hit:{href:string})=>hit.href.includes('/'+id+'/open?root=chosen&')));
  assert.equal((await other.request.get(origin+'/api/personal-drives/search?'+new URLSearchParams({q:'budget',connection:id,root:'chosen'}))).status(),404);
  const recentSearch = await owner.request.get(origin + '/api/personal-drives/search?q=uploaded.txt');
  assert.equal(recentSearch.status(),200);
  assert.ok((await recentSearch.json()).results.some((hit: { name: string }) => hit.name === 'uploaded.txt'));

  await page.getByRole('heading',{name:'OneDrive · 문서',exact:true}).waitFor();
  await page.getByRole('button',{name:'격자 보기',exact:true}).click();
  assert.equal(await page.locator('.personal-file-list[data-layout="grid"]').count(),1);
  const card=page.locator('.file-grid-card').filter({hasText:'budget-personal.txt'}).first();
  await card.locator('.document-format-icon').getByText('TXT').waitFor();
  const artBox=await card.locator('.file-icon').boundingBox();
  const titleBox=await card.locator('.filename').boundingBox();
  const footerBox=await card.locator('.file-grid-footer').boundingBox();
  assert.ok(artBox && titleBox && footerBox && artBox.y+artBox.height<=titleBox.y && titleBox.y+titleBox.height<=footerBox.y);
  await page.getByRole('button',{name:'목록 보기',exact:true}).click();
  const pickerButton=page.getByRole('button',{name:'개인 드라이브 선택 · OneDrive · 문서',exact:true});
  await pickerButton.click();
  await page.getByRole('option',{name:/문서/}).click();
  const scopes=page.getByRole('combobox',{name:'파일 검색 범위'});
  assert.equal(await scopes.count(),0);
  const scopeToggle=page.getByRole('button',{name:'검색 필터',exact:true});
  await scopeToggle.click();await scopes.waitFor();await scopeToggle.click();
  const nameButton=page.getByRole('button',{name:'budget-personal.txt',exact:true});
  assert.equal(await nameButton.evaluate(el=>getComputedStyle(el).borderTopWidth),'0px');
  const personalSearch = page.getByRole('searchbox',{name:'파일 이름 검색',exact:true});
  await personalSearch.fill('uploaded');
  assert.ok(await personalSearch.evaluate(input=>{
    const box=input.parentElement!.getBoundingClientRect(),rect=input.getBoundingClientRect();
    return rect.top>box.top && rect.bottom<box.bottom && getComputedStyle(input).borderTopWidth==='0px';
  }));
  assert.equal(await page.getByRole('button',{name:'budget-personal.txt',exact:true}).count(),0);
  await page.getByRole('button',{name:'uploaded.txt',exact:true}).click();
  await page.getByRole('button',{name:'최근 열어본 파일',exact:true}).click();
  await page.getByRole('button',{name:'uploaded.txt',exact:true}).waitFor();
  await page.getByRole('button',{name:'내 파일',exact:true}).click();

  const newFolder = page.getByRole('button',{name:'새 폴더',exact:true});
  const connectionButton = page.getByRole('button',{name:'연결 정보',exact:true});
  await page.locator('.pd-tabs ~ .td-create summary').click();
  await newFolder.waitFor();
  assert.ok((await newFolder.boundingBox())!.x < (await connectionButton.boundingBox())!.x);
  await newFolder.click();
  const createDialog = page.getByRole('dialog',{name:'새 폴더',exact:true});
  await createDialog.getByLabel('폴더 이름').fill('새 테스트 폴더');
  await createDialog.getByRole('button',{name:'만들기',exact:true}).click();
  await page.getByRole('button',{name:'새 테스트 폴더',exact:true}).waitFor();
  assert.equal((await owner.request.post(origin + '/api/personal-drives/' + id + '/folders?root=chosen',{
    headers:{Origin:origin},data:{name:'차단 폴더',parent:'other'},
  })).status(),404);
  const hero = page.locator('.workspace-page-banner');
  const art = hero.locator('.workspace-hero-backdrop img');
  const artBefore = await art.boundingBox();
  await connectionButton.click();
  const connectionDetails = page.getByRole('complementary',{name:'연결 정보',exact:true});
  await connectionDetails.locator('dl > div').filter({hasText:'폴더 생성'}).getByText('가능',{exact:true}).waitFor();
  assert.deepEqual(await art.boundingBox(),artBefore);
  assert.equal(await hero.evaluate(element=>element.scrollTop),0);
  assert.equal(await connectionDetails.getByRole('button',{name:'연결할 폴더 추가',exact:true}).count(),0);
  await connectionDetails.getByText('폴더 연결 관리',{exact:true}).click();
  await page.getByRole('button', { name:'연결할 폴더 추가', exact:true }).click();
  await page.getByRole('button', { name:'보관', exact:true }).click();
  await page.getByRole('button', { name:'이 폴더 연결', exact:true }).click();
  let releasePreview!: () => void;
  const previewHold = new Promise<void>(resolve => { releasePreview = resolve; });
  const photo=page.getByRole('button',{name:'budget-photo.png',exact:true});
  // Exercise the loading state before the full-screen viewer can decode the
  // same URL. A cached image can skip the network route and the spinner.
  const isPhotoPreview = (url: URL) => url.pathname === '/api/personal-drives/' + id + '/preview'
    && url.searchParams.get('item') === 'second-file';
  await page.route(isPhotoPreview, async route => { await previewHold; await route.continue(); });
  await page.getByRole('button',{name:'budget-photo.png 작업'}).click();
  await page.getByRole('button',{name:'상세정보',exact:true}).click();
  const details = page.getByRole('complementary', { name:'파일 정보' });
  const previewStatus = details.getByRole('status').filter({hasText:'미리보기를 불러오는 중…'});
  try {
    await previewStatus.locator('.loading-spinner').waitFor();
  } finally {
    releasePreview();
    await page.unroute(isPhotoPreview);
  }
  await previewStatus.waitFor({state:'hidden'});
  await details.getByRole('link', { name:'OneDrive에서 원문 열기' }).waitFor();
  await details.getByText('수정일', { exact:true }).waitFor();
  await details.locator('img').evaluate(image => image.decode());
  const rowBounds = await page.getByRole('button', { name:'budget-photo.png', exact:true }).boundingBox();
  const detailsBounds = await details.boundingBox();
  assert.ok(rowBounds && detailsBounds && detailsBounds.x >= rowBounds.x + rowBounds.width);
  await page.setViewportSize({width:560,height:850});
  assert.notEqual(await details.locator('.personal-file-preview').evaluate(element => getComputedStyle(element).position),'fixed');
  await page.setViewportSize({width:1280,height:720});
  await details.getByRole('button',{name:'파일 정보 닫기'}).click();
  await details.waitFor({state:'hidden'});
  await photo.click();
  const photoDialog=page.getByRole('dialog',{name:'budget-photo.png 미리보기'});
  await photoDialog.getByRole('img',{name:'budget-photo.png'}).evaluate(image => (image as HTMLImageElement).decode());
  assert.equal(await photoDialog.evaluate(el=>el.clientWidth),page.viewportSize()?.width);
  await photoDialog.getByRole('button',{name:'미리보기 닫기'}).click();
  await photoDialog.waitFor({state:'hidden'});
  const ownThumbnail = await owner.request.get(origin + '/api/personal-drives/' + id + '/thumbnail?root=second&item=second-file');
  assert.equal(ownThumbnail.status(),200);
  assert.equal(ownThumbnail.headers()['content-type'],'image/png');
  assert.equal(ownThumbnail.headers()['cache-control'],'private, no-store');
  for (const route of ['thumbnail','preview','download']) {
    assert.equal((await other.request.get(origin + '/api/personal-drives/' + id + '/' + route + '?root=second&item=second-file')).status(),404);
    assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/' + route + '?root=chosen&item=second-file')).status(),404);
  }
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/thumbnail?root=chosen&item=inside')).status(),502);
  await connectionButton.click();
  await connectionDetails.getByText('폴더 연결 관리',{exact:true}).click();
  assert.equal((await owner.request.post(origin + '/api/personal-drives/' + id + '/root', {
    headers:{Origin:origin},data:{folder:'protected-child'},
  })).status(),200);
  assert.equal(await page.getByRole('link',{name:'OneDrive 휴지통 열기',exact:true}).getAttribute('href'),
    'https://onedrive.live.com/recycle');
  await page.getByLabel('연결된 폴더').selectOption('chosen');
  await page.getByRole('button', { name:'uploaded.txt', exact:true }).waitFor();
  const deleteUrl = (root:string,item:string) => origin + '/api/personal-drives/' + id + '/file?' + new URLSearchParams({root,item});
  const deletionHeaders = {Origin:origin,'If-Match':'"uploaded-revision"'};
  assert.equal((await other.request.delete(deleteUrl('chosen','uploaded'),{headers:deletionHeaders})).status(),404);
  assert.equal((await owner.request.delete(deleteUrl('chosen','excluded'),{headers:deletionHeaders})).status(),404);
  assert.equal((await owner.request.delete(deleteUrl('chosen','chosen'),{headers:deletionHeaders})).status(),404);
  items.set('foreign-local', {...file('foreign-local','foreign.txt','chosen'),
    parentReference:{id:'chosen',driveId:'different-drive'}});
  assert.equal((await owner.request.delete(deleteUrl('chosen','foreign-local'),{headers:deletionHeaders})).status(),403);
  assert.equal((await owner.request.delete(deleteUrl('chosen','uploaded'),{
    headers:{...deletionHeaders,'If-Match':'"stale"'},
  })).status(),409);
  const folderDeleteUrl = (item:string) => origin + '/api/personal-drives/' + id + '/folder?' +
    new URLSearchParams({root:'chosen',item});
  const deleteFolder = (item:string, revision = item) => owner.request.delete(folderDeleteUrl(item),{
    headers:{Origin:origin,'If-Match':'"' + revision + '-revision"'},
  });
  assert.equal((await deleteFolder('chosen')).status(),409);
  assert.equal((await deleteFolder('protected-parent')).status(),409);
  const duplicateConnection = randomUUID();
  await db.query(`INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name)
    SELECT $2,account_id,provider,sealed_token,'protected-child','같은 OneDrive의 별도 연결'
    FROM personal_drive_connection WHERE id=$1`,[id,duplicateConnection]);
  await db.query(`UPDATE personal_drive_connection SET additional_roots=COALESCE((
    SELECT jsonb_agg(root) FROM jsonb_array_elements(additional_roots) root WHERE root->>'id'<>'protected-child'
  ),'[]') WHERE id=$1`,[id]);
  assert.equal((await deleteFolder('protected-parent')).status(),409);
  await db.query('DELETE FROM personal_drive_connection WHERE id=$1',[duplicateConnection]);
  assert.equal((await owner.request.post(origin + '/api/personal-drives/' + id + '/root',{
    headers:{Origin:origin},data:{folder:'protected-child'},
  })).status(),200);
  assert.equal((await deleteFolder('protected-child')).status(),409);
  assert.equal((await deleteFolder('other')).status(),404);
  assert.equal((await deleteFolder('created-folder','stale')).status(),409);
  assert.deepEqual(trashed,[]);
  assert.equal(await page.getByRole('checkbox',{name:'연결 상위 폴더 선택',exact:true}).count(),0);
  await page.getByRole('checkbox',{name:'uploaded.txt 선택',exact:true}).check();
  await page.getByRole('checkbox',{name:'second-trash.txt 선택',exact:true}).check();
  await page.getByRole('checkbox',{name:'denied-trash.txt 선택',exact:true}).check();
  await page.getByRole('checkbox',{name:'새 테스트 폴더 선택',exact:true}).check();
  await page.getByRole('button',{name:'선택한 4개 삭제',exact:true}).click();
  const trashDialog = page.getByRole('dialog',{name:'선택한 항목을 OneDrive 휴지통으로 이동할까요?'});
  await trashDialog.getByText('uploaded.txt',{exact:true}).waitFor();
  await trashDialog.getByText('second-trash.txt',{exact:true}).waitFor();
  await trashDialog.getByText('선택한 폴더의 하위 항목도 함께 이동합니다.',{exact:true}).waitFor();
  await trashDialog.getByRole('button',{name:'휴지통으로 이동',exact:true}).click();
  await page.getByRole('status').filter({hasText:'3개 항목을 OneDrive 휴지통으로 이동했습니다.'}).waitFor();
  await page.getByRole('button',{name:'uploaded.txt',exact:true}).waitFor({state:'hidden'});
  await page.getByRole('alert').getByText(/denied-trash.txt/).waitFor();
  assert.ok(await page.getByRole('checkbox',{name:'denied-trash.txt 선택',exact:true}).isChecked());
  await page.getByRole('button',{name:'새 테스트 폴더',exact:true}).waitFor({state:'hidden'});
  assert.deepEqual(trashed.sort(),['created-folder','trash-second','uploaded']);
  const trashListUrl = origin + '/api/personal-drives/trash';
  const ownTrash = await (await owner.request.get(trashListUrl)).json();
  assert.deepEqual(ownTrash.items.map((item:{name:string})=>item.name).sort(),['second-trash.txt','uploaded.txt','새 테스트 폴더'].sort());
  assert.deepEqual((await (await other.request.get(trashListUrl)).json()).items,[]);
  recycleBin.delete('trash-second');
  assert.equal((await (await owner.request.get(trashListUrl)).json()).items
    .some((item:{name:string})=>item.name==='second-trash.txt'),false);

  assert.equal((await owner.request.delete(origin + '/api/personal-drives/' + id + '/root?root=protected-child',{
    headers:{Origin:origin},
  })).status(),200);


  async function uploadFresh(folderId: string, name: string) {
    const query = new URLSearchParams({ root:'chosen', folder:folderId, name });
    const response = await owner.request.post(origin + '/api/personal-drives/' + id + '/upload?' + query, {
      headers: { Origin:origin, 'Content-Type':'application/octet-stream' }, data:Buffer.from('new content'),
    });
    assert.equal(response.status(),201);
    assert.equal((await response.json()).immediatelySearchable,true);
  }
  await uploadFresh('nested', 'budget-fresh-nested.txt');
  await uploadFresh('chosen', 'budget-fresh-overflow.txt');
  let releaseColdLeaf!: () => void;
  watchColdParent = true;
  holdFreshNested = new Promise(resolve => { releaseColdLeaf = resolve; });
  const coldParentRead = once(prefetched, 'cold-parent', { signal:AbortSignal.timeout(5000) });
  const coldSearch = owner.request.get(origin + '/api/personal-drives/search?q=budget-fresh-nested');
  try { await coldParentRead; }
  finally {
    releaseColdLeaf();
    holdFreshNested = undefined;
    watchColdParent = false;
  }
  assert.ok((await (await coldSearch).json()).results.some((hit: { id:string }) => hit.id === 'fresh-nested'));
  await db.query(`UPDATE personal_drive_connection SET recent_uploads = (
    SELECT jsonb_agg(CASE WHEN entry->>'item_id'='fresh-nested' THEN entry-'parent_id' ELSE entry END)
    FROM jsonb_array_elements(recent_uploads) uploads(entry)
  ) WHERE id=$1`, [id]);
  const legacySearch = await owner.request.get(origin + '/api/personal-drives/search?q=budget-fresh-nested.txt');
  assert.ok((await legacySearch.json()).results.some((hit: { id:string }) => hit.id === 'fresh-nested'));
  const legacyParent = await db.query(`SELECT entry->>'parent_id' AS parent
    FROM personal_drive_connection p CROSS JOIN LATERAL jsonb_array_elements(p.recent_uploads) uploads(entry)
    WHERE p.id=$1 AND entry->>'item_id'='fresh-nested'`, [id]);
  assert.equal(legacyParent.rows[0]?.parent,'nested');
  const folderUrl = origin + '/api/personal-drives/' + id + '/folder';
  const firstPage = await (await owner.request.get(folderUrl)).json();
  assert.equal(firstPage.entries.length,60);
  assert.ok(!firstPage.entries.some((entry: { id:string }) => entry.id === 'fresh-overflow' || entry.id === 'fresh-nested'));
  const nextPage = await (await owner.request.get(folderUrl + '?cursor=' + firstPage.cursor)).json();
  assert.equal(nextPage.entries[0].id,'fresh-overflow');

  let releaseIndex!: () => void;
  holdIndex = new Promise(resolve => { releaseIndex = resolve; });
  try {
    assert.equal(await nav.getByRole('button',{name:'내 드라이브',exact:true}).count(),0);
    assert.equal(await page.locator('#desktop-sidebar .secondary-search-tools').count(),0);
    await page.goto(origin+'/?view=storage-search');
    const searchBox = page.getByRole('textbox', { name:'통합 검색어' });
    await searchBox.focus();
    assert.deepEqual(await searchBox.evaluate(input => [
      getComputedStyle(input).outlineStyle, getComputedStyle(input.parentElement!).outlineStyle,
    ]), ['none','solid']);
    await searchBox.fill('budget');
    await page.getByRole('button', { name:'검색', exact:true }).click();
    await page.getByRole('button', { name:'budget-team.md' }).waitFor({ timeout:5000 });
    await page.getByRole('button', { name:'budget-fresh-nested.txt', exact:true }).waitFor({ timeout:5000 });
    await page.getByRole('button', { name:'budget-fresh-overflow.txt', exact:true }).waitFor({ timeout:5000 });
    assert.ok(await page.getByText('저장소를 검색하는 중…', { exact:true }).isVisible());
  } finally {
    releaseIndex();
    holdIndex = undefined;
  }
  await page.getByRole('button', { name:'budget-personal.txt',exact:true }).waitFor();
  const teamHit = page.getByRole('button', {name:'budget-team.md',exact:true});
  await teamHit.click();
  const searchDetails = page.getByRole('complementary',{name:'파일 정보'});
  assert.match((await searchDetails.getByRole('link',{name:'전용 뷰어에서 열기'}).getAttribute('href'))!, /^\/\?read=1&file=/);
  await searchDetails.getByRole('button',{name:'파일 정보 닫기'}).click();
  await searchDetails.waitFor({state:'hidden'});
  assert.ok(await teamHit.evaluate(element => element === document.activeElement));
  await page.getByRole('button', { name:'budget-photo.png',exact:true }).click();
  const personalDetails = page.getByRole('complementary',{name:'파일 정보'});
  const personalOriginal = personalDetails.getByRole('link',{name:'OneDrive에서 원문 열기'});
  assert.equal(await personalOriginal.getAttribute('href'), '/api/personal-drives/' + id + '/open?root=second&item=second-file');
  await personalDetails.locator('img[alt="budget-photo.png"]').evaluate(image => (image as HTMLImageElement).decode());
  await page.getByRole('button', { name:'budget-fresh-nested.txt', exact:true }).waitFor();
  await page.getByRole('button', { name:'budget-fresh-overflow.txt', exact:true }).waitFor();
  assert.equal(await page.getByRole('button', { name:'budget-outside.txt' }).count(), 0);
  assert.equal(await page.getByRole('button', { name:'budget-unverified.txt' }).count(), 0);
  await page.getByText('일부 OneDrive 검색 결과만 확인했습니다.', { exact: false }).waitFor();
  await page.getByRole('button', { name:'budget-provider-only.txt', exact:true }).waitFor();
  assert.equal(await page.getByRole('button', { name:'budget-far.txt', exact:true }).count(),0);
  assert.equal(await page.getByRole('button', { name:'budget-wrong-ancestor.txt', exact:true }).count(),0);
  assert.equal(farFolderReads,0);
  omitProviderOnly = true;
  holdIndex = new Promise(resolve => { releaseIndex = resolve; });
  let releaseFreshNested!: () => void;
  holdFreshNested = new Promise(resolve => { releaseFreshNested = resolve; });
  const earlyRead = once(prefetched, 'read', { signal:AbortSignal.timeout(5000) });
  const warmSearch = owner.request.get(origin + '/api/personal-drives/search?q=budget');
  try {
    await earlyRead;
    assert.deepEqual(warmReadOrder.slice(0, 2), ['parent', 'candidate']);
  }
  finally {
    releaseFreshNested();
    holdFreshNested = undefined;
    releaseIndex();
    holdIndex = undefined;
  }
  const warmResult = await (await warmSearch).json();
  assert.ok(warmResult.results.some((entry: { name:string }) => entry.name === 'budget-team.md'));
  assert.ok(!warmResult.results.some((entry: { id:string }) => entry.id === 'provider-only'));
  items.set('inside', file('inside', 'budget-personal.txt', 'other'));
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/open?item=inside', {maxRedirects:0})).status(), 404);
  const otherSearch = await (await other.request.get(origin + '/api/personal-drives/search?q=budget-fresh')).json();
  assert.ok(!otherSearch.results.some((entry: { id:string }) => entry.id.startsWith('fresh-')));
  items.set('fresh-nested', file('fresh-nested','budget-fresh-nested.txt','other'));
  const movedSearch = await (await owner.request.get(origin + '/api/personal-drives/search?q=budget-fresh')).json();
  assert.ok(!movedSearch.results.some((entry: { id:string }) => entry.id === 'fresh-nested'));
  assert.ok(movedSearch.results.some((entry: { id:string }) => entry.id === 'fresh-overflow'));


  await db.query("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key) VALUES(1,$1,'budget-tail-team.md',$2)",
    [root.id, randomUUID()]);
  const {rows:[{olderAt}]} = await db.query('SELECT now() - interval \'1 minute\' AS "olderAt"');
  const older = Array.from({ length: 19 }, (_, i) => {
    const itemId = 'tail-old-' + i;
    const name = 'budget-tail-old-' + i + '.txt';
    items.set(itemId, file(itemId, name, i === 18 ? 'other' : 'nested'));
    return { root_id: 'chosen', parent_id: 'nested', item_id: itemId, folded_name: name, uploaded_at: olderAt.toISOString() };
  });
  await db.query('UPDATE personal_drive_connection SET recent_uploads=recent_uploads || $2::jsonb WHERE id=$1',
    [id, JSON.stringify(older)]);

  let releaseTailPage!: () => void;
  holdTailPage = new Promise(resolve => { releaseTailPage = resolve; });
  holdIndex = new Promise(resolve => { releaseIndex = resolve; });
  try {
    await uploadFresh('nested', 'budget-tail-new.txt');
    await page.getByRole('textbox', { name:'통합 검색어' }).fill('budget-tail');
    await page.getByRole('button', { name:'검색', exact:true }).click();
    await page.getByRole('button', { name:'budget-tail-team.md' }).waitFor({ timeout:5000 });
    await page.getByRole('button', { name:'budget-tail-new.txt', exact:true }).waitFor({ timeout:5000 });
    await page.getByText('저장소를 검색하는 중…', { exact:true }).waitFor({ timeout:5000 });
    assert.deepEqual(tailItemReads, []);
  } finally {
    releaseTailPage();
    holdTailPage = undefined;
    releaseIndex();
    holdIndex = undefined;
  }
  await page.getByText('저장소를 검색하는 중…', { exact:true }).waitFor({ state:'hidden', timeout:5000 });
  for (const i of [0, 16, 17])
    assert.equal(await page.getByRole('button', { name:'budget-tail-old-' + i + '.txt', exact:true }).count(), 1);
  assert.equal(await page.getByRole('button', { name:'budget-tail-old-18.txt', exact:true }).count(), 0);
  assert.deepEqual(tailItemReads.sort(), ['tail-old-17', 'tail-old-18']);
  assert.equal((await owner.request.delete(origin + '/api/personal-drives/' + id + '/root?root=second', { headers:{ Origin:origin } })).status(),200);
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/preview?root=second&item=second-file')).status(),404);
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/folder')).status(),200);
  await page.locator('#desktop-sidebar').getByRole('button',{name:'휴지통',exact:true}).click();
  await page.getByRole('group',{name:'휴지통 보기'}).getByRole('button',{name:'개인 저장소',exact:true}).click();
  const personalTrash = page.getByRole('region',{name:'개인 OneDrive 휴지통',exact:true});
  await personalTrash.getByText('새 테스트 폴더',{exact:true}).waitFor();
  const services=page.locator('.personal-trash-services');
  assert.equal(await services.getByRole('link',{name:'OneDrive 휴지통 열기',exact:true}).getAttribute('href'),'https://onedrive.live.com/recycle');
  await services.getByText(/팀 휴지통 권한은 개인 저장소에/).waitFor();
  if(process.env.CIBO_MEMBER_SHOTS) await services.screenshot({path:process.env.CIBO_MEMBER_SHOTS+'/trash.png'});
  assert.equal(await personalTrash.getByRole('button',{name:'휴지통 비우기',exact:true}).count(),0);
  const tabs=page.getByRole('group',{name:'휴지통 보기'});
  const catalogPath=origin+'/api/personal-drives';
  const originalCatalog=await (await owner.request.get(catalogPath)).json();
  for(const includeOneDrive of [true,false]){
    await tabs.getByRole('button',{name:'팀 드라이브',exact:true}).click();
    await page.route(catalogPath,route=>route.fulfill({json:{...originalCatalog,connections:[
      ...(includeOneDrive?originalCatalog.connections:[]),
      ...['google','mybox'].map(provider=>({provider,roots:[],id:provider})),
    ]}}));
    await tabs.getByRole('button',{name:'개인 저장소',exact:true}).click();
    assert.equal(await services.getByRole('link',{name:'Google Drive 휴지통 열기'}).getAttribute('href'),'https://drive.google.com/drive/trash');
    assert.equal(await services.getByRole('link',{name:'MYBOX 열기'}).getAttribute('href'),'https://mybox.naver.com/');
    assert.equal(await personalTrash.count(),includeOneDrive?1:0);
    if(includeOneDrive && process.env.CIBO_MEMBER_SHOTS){
      await personalTrash.getByText('새 테스트 폴더',{exact:true}).waitFor();
      await services.screenshot({path:process.env.CIBO_MEMBER_SHOTS+'/services.png'});
    }
    await page.unroute(catalogPath);
  }
  await nav.getByRole('button', {name:'플러그인', exact:true}).click();
  await page.getByRole('button', {name:'내 연결',exact:true}).click();
  await page.getByRole('button',{name:/^OneDrive · 문서 .* 설정$/}).click();
  const settingsButton=(name:string)=>page.getByRole('button',{name,exact:true});
  const linkDialog=page.getByRole('dialog');
  const chooseRoot=(name:string)=>linkDialog.getByRole('button',{name,exact:true}).click();
  await settingsButton('폴더 추가').click();
  await chooseRoot('보관');await chooseRoot('이 폴더 연결');
  await settingsButton('보관 연결 변경').click();
  await chooseRoot('범위 밖');await chooseRoot('이 폴더로 변경');
  await settingsButton('범위 밖 연결 해제').waitFor();
  if(process.env.GDRIVE_SCREENSHOTS)await page.screenshot({path:process.env.GDRIVE_SCREENSHOTS+'/onedrive-settings.png'});
  await settingsButton('범위 밖 연결 해제').click();await chooseRoot('해제 확인');
  await settingsButton('범위 밖 연결 해제').waitFor({state:'hidden'});
  assert.equal((await owner.request.get(origin+'/api/personal-drives/'+id+'/folder?root=chosen')).status(),200);
  assert.equal((await owner.request.get(origin+'/api/personal-drives/'+id+'/folder?root=other')).status(),404);
  const prior=(await db.query('SELECT root_id,additional_roots,credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0];
  await db.query('UPDATE personal_drive_connection SET reauth_required=true WHERE id=$1',[id]);
  await page.evaluate(()=>window.dispatchEvent(new Event('cibo-personal-auth-changed')));
  await page.getByRole('button',{name:'알림',exact:true}).click();
  const alert=page.getByRole('region',{name:'개인 드라이브 인증 알림'});
  await alert.getByRole('button',{name:'인증 갱신',exact:true}).click();
  await settingsButton('인증 갱신').click();
  await page.getByText('인증을 갱신했습니다. 기존 폴더와 권한 설정을 유지했습니다.').waitFor();
  assert.deepEqual((await db.query('SELECT root_id,additional_roots,credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0],{...prior,credential_revision:prior.credential_revision+1});
  assert.equal((await (await owner.request.get(origin+'/api/personal-drives/auth-notices')).json()).length,0);
  const {rows:[stored]}=await db.query('SELECT account_id,sealed_token,credential_revision FROM personal_drive_connection WHERE id=$1',[id]);
  const readOnly=sealSecret(serverEnv,JSON.stringify(['personal-drive','onedrive',stored.account_id,id]),JSON.stringify({access:'fixture-access',refresh:'fixture-refresh',expiresAt:Date.now()+3600000,scope:'Files.Read'}));
  await db.query('UPDATE personal_drive_connection SET sealed_token=$2 WHERE id=$1',[id,readOnly]);
  const startRead=await owner.request.post(origin+'/api/personal-drives/start',{headers:{Origin:origin},data:{provider:'onedrive',renewDrive:id}});
  const readAuth=new URL((await startRead.json()).url);assert.ok(readAuth.searchParams.get('scope')?.includes('Files.Read'));assert.ok(!readAuth.searchParams.get('scope')?.includes('Files.ReadWrite'));
  const wrongScope=await owner.request.get(readAuth.searchParams.get('redirect_uri')+'?code=fixture-code&state='+readAuth.searchParams.get('state'),{maxRedirects:0});
  assert.match(wrongScope.headers().location,/personalDrive=failed/);
  assert.equal((await db.query('SELECT credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0].credential_revision,stored.credential_revision);
  const deniedReadUpload=await owner.request.post(origin+'/api/personal-drives/'+id+'/upload?root=chosen&folder=chosen&name=test.txt',{
    headers:{Origin:origin,'Content-Type':'application/octet-stream'},data:Buffer.from('blocked'),
  });
  assert.equal(deniedReadUpload.status(),403);
  const begin=async (data:object)=>new URL((await (await owner.request.post(origin+'/api/personal-drives/start',{
    headers:{Origin:origin},data:{provider:'onedrive',...data},
  })).json()).url);
  const finish=async (auth:URL,code:string)=>owner.request.get(auth.searchParams.get('redirect_uri')+'?code='+code+'&state='+auth.searchParams.get('state'),{maxRedirects:0});
  const write=await begin({upgradeDrive:id});
  assert.match(write.searchParams.get('scope')!,/Files\.ReadWrite$/);
  assert.match((await finish(write,'fixture-code')).headers().location,/personalDrive=connected-write/);
  assert.deepEqual((await db.query('SELECT root_id,additional_roots,credential_revision FROM personal_drive_connection WHERE id=$1',[id])).rows[0],{...prior,credential_revision:stored.credential_revision+1});

  await settingsButton('계정 연결 해제').click();
  await settingsButton('계정 해제 확인').click();
  await page.getByText('연결된 OneDrive 계정이 없습니다.',{exact:true}).waitFor();
  await nav.getByRole('button',{name:'OneDrive · 문서',exact:true}).waitFor({state:'hidden'});
  assert.equal((await owner.request.get(origin + '/api/personal-drives/' + id + '/folder')).status(), 404);
  const initial=await begin({});
  assert.match(initial.searchParams.get('scope')!,/Files\.Read$/);
  assert.match((await finish(initial,'read-code')).headers().location,/personalDrive=connected/);
  const current=(await (await owner.request.get(origin+'/api/personal-drives')).json()).connections;
  assert.equal(current.find((c:{provider:string})=>c.provider==='onedrive').writeAccess,false);

});
