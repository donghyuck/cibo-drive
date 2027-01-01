import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes,createHash} from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import type {AddressInfo} from 'node:net';
import express from 'express';
import pg from 'pg';
import {S3Client} from '@aws-sdk/client-s3';
import {chromium} from 'playwright-core';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {driveRouter} from './drive.js';
import {migrate} from './database.js';

async function readResult(client:Client, name='connection_status'){
  const result=await client.callTool({name,arguments:{}});
  assert.ok(!result.isError,name);
  const data=result.structuredContent;
  assert.ok(data && typeof data==='object' && !Array.isArray(data),name);
  return data as Record<string,unknown>;
}

test('new non-owner accounts approve the same ChatGPT client without prior grants',async t=>{
  const connectionString=process.env.DATABASE_URL!;
  assert.ok(['localhost','127.0.0.1'].includes(new URL(connectionString).hostname));
  const admin=new pg.Pool({connectionString});
  const schema='consent_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  const db=new pg.Pool({connectionString,options:'-c search_path='+schema});
  const s3=new S3Client({region:'us-east-1',endpoint:'http://127.0.0.1:1',credentials:{accessKeyId:'fixture',secretAccessKey:'fixture'}});
  t.after(async()=>{s3.destroy();await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()});
  await migrate(db);
  const app=express(),server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections()});
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  app.use('/api',driveRouter({db,origin,s3,serverEnv:{CIBO_STORAGE_MASTER_KEY:'c'.repeat(64)},bucket:'fixture',clientId:'fixture',masterSubject:'nobody',
    verify:async subject=>({subject,email:subject+'@example.invalid'})}));
  app.use(express.static(fileURLToPath(new URL('../../web/out/',import.meta.url))));
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const stable='https://chatgpt.com/connector_platform_oauth_redirect';
  const client_id='cibo-chatgpt';
  const portal='https://chatgpt.com/connector/oauth/PlsfTqf2suSu';
  for(const [uri,len,client,status] of [
    [portal,1024,client_id,303],[portal,1025,client_id,400],
    [stable,512,client_id,303],[stable,513,client_id,400],
    [portal+'x',32,client_id,400],[portal,32,'cibo-knowledge',400],
  ] as const){
    const params=new URLSearchParams({client_id:client,redirect_uri:uri,state:'s'.repeat(len),
      response_type:'code',scope:'documents:read',code_challenge:'a'.repeat(43),code_challenge_method:'S256'});
    const response=await fetch(origin+'/api/oauth/authorize?'+params,{redirect:'manual'});
    assert.equal(response.status,status);
  }
  for (const role of ['editor','viewer','personal']) {
    const team=role!=='personal';
    await db.query("INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('https://accounts.google.com',$1,$2,'active','viewer')",[role,role+'@example.invalid']);
    if(team) await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,$2 FROM user_acnt WHERE oidc_subject=$1",[role,role]);
    // Exercise an initial grant, a declined challenge and a separate narrowly scoped grant.
    {
      const page=await browser.newPage({locale:'ko-KR',viewport:{width:390,height:844}});
      page.setDefaultTimeout(6000);
      const accesses:string[]=[];
      page.on('request', r=>{if(/\/api\/(personal-mail|gitlab)/.test(r.url()))accesses.push(r.url())});
      const headers={Origin:origin};
      await page.request.post(origin+'/api/login',{headers,data:{credential:role}});
      await page.route(portal+'?*',route=>route.fulfill({body:'fixture'}));
      const grant=async(scope:string,approve:boolean,expected=scope)=>{
        const verifier=randomBytes(32).toString('base64url');
        const state=randomUUID();
        const params=new URLSearchParams({client_id,redirect_uri:portal,response_type:'code',state,scope,
          code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
        await page.goto(origin+'/api/oauth/authorize?'+params);
        const card=page.locator('.oauth-card');
        await card.waitFor();
        const services=expected.split(' ').slice(1);
        if(scope==='documents:read'){
          assert.equal(await card.locator('input').count(),0);
          assert.deepEqual(accesses,[]);
        }
        assert.equal(await card.locator('input:checked').count(),0);
        if(scope.includes('storage:write')){
          const box=card.locator('input[value="storage:write"]');
          assert.ok(await box.isDisabled());
          const explanation=await box.locator('xpath=ancestor::label').innerText();
          for(const term of ['Google Drive','MYBOX','TXT','8 MiB','덮어쓰지'])assert.ok(explanation.includes(term));
        }
        if(approve)for(const k of services)await card.locator('input[value="'+k+'"]').check();
        await card.locator('.oauth-actions button').nth(approve?1:0).click();
        await page.waitForURL(u=>u.searchParams.get('state')===state&&u.origin==='https://chatgpt.com');
        const query=new URL(page.url()).searchParams;
        if(!approve){assert.equal(query.get('error'),'access_denied');assert.equal(query.has('code'),false);return;}
        const response=await page.request.post(origin+'/api/oauth/token',{form:{client_id,redirect_uri:portal,
          code:query.get('code')!,code_verifier:verifier,grant_type:'authorization_code'}});
        assert.equal(response.status(),200);
        const token=await response.json();
        assert.equal(token.scope,expected);
        const client=new Client({name:'scope-test',version:'1'});
        await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{
          requestInit:{headers:{Authorization:'Bearer '+token.access_token}}}));
        return client;
      };
      const minimal=(await grant('documents:read',true))!;
      const initialStatus=await readResult(minimal);
      assert.deepEqual(initialStatus.grantedServiceScopes,[]);
      const names=(await minimal.listTools()).tools.map(t=>t.name);
      // Both web callbacks advertise tools before consent. Exercise read-only calls
      // to verify dispatch stops at the permission prompt.
      assert.ok(!names.some(name=>name.startsWith('request_')));
      for(const [name,extra] of [
        ['list_mail_accounts','mail:read'],
        ['list_gitlab_projects','repository:read'],
        ['list_personal_app_files','storage:read'],
        ...(team ? [['list_google_svn_bindings','repository:read storage:read']] : []),
      ]){
        assert.ok(names.includes(name),name);
        const challenge=await minimal.callTool({name,arguments:{}});
        assert.equal(challenge.isError,true);
        const auth=challenge._meta?.['mcp/www_authenticate'] as string[];
        assert.ok(auth[0].includes('error="insufficient_scope"'));
        assert.ok(auth[0].endsWith('scope="documents:read '+extra+'"'));
      }
      const legacy=(await grant('documents:read mail:read mail:draft mail:send repository:read repository:write storage:read',true,'documents:read'))!;
      assert.deepEqual((await readResult(legacy)).grantedServiceScopes,[]);
      await legacy.close();
      if(!team){
        const storage=(await grant('documents:read storage:read storage:write',true))!;
        const status=await readResult(storage);
        assert.deepEqual(status.grantedServiceScopes,['storage:read','storage:write']);
        assert.deepEqual((await readResult(storage,'list_personal_app_files')).folders,[]);
        assert.equal((await storage.callTool({name:'list_mail_accounts',arguments:{}})).isError,true);
        await storage.close();
      }
      await grant('documents:read mail:read',false);
      assert.ok(!(await minimal.callTool({name:'connection_status',arguments:{}})).isError);
      assert.ok((await minimal.callTool({name:'list_mail_accounts',arguments:{}})).isError);
      const mail=(await grant('documents:read mail:read',true))!;
      assert.deepEqual((await readResult(mail)).grantedServiceScopes,['mail:read']);
      assert.ok(!(await mail.callTool({name:'list_mail_accounts',arguments:{}})).isError);
      assert.deepEqual((await mail.listTools()).tools.map(t=>t.name),names);
      const denied=await mail.callTool({name:'list_personal_app_files',arguments:{}});
      assert.equal(denied.isError,true);
      assert.match(String(denied._meta?.['mcp/www_authenticate']),/scope="documents:read mail:read storage:read"/);
      assert.ok((await minimal.callTool({name:'list_mail_accounts',arguments:{}})).isError);
      await minimal.close();await mail.close();
      const tokens=await (await page.request.get(origin+'/api/mcp-tokens')).json();
      assert.equal(tokens.length,team?3:4);
      for(const t of tokens)assert.equal((await page.request.delete(origin+'/api/mcp-tokens/'+t.id,{headers})).status(),204);
      await page.close();
    }
    for(const locale of ['ko-KR','en-US']) for(const appearance of ['day','night'])
    for(const width of [390,1280]) for (const edit of [true,false]) {
      const page=await browser.newPage({locale,viewport:{width,height:844}});
      page.setDefaultTimeout(6000);
      await page.addInitScript(theme=>localStorage.setItem('cibo.appearance',theme),appearance);

      assert.equal((await page.request.post(origin+'/api/login',{headers:{Origin:origin},data:{credential:role}})).status(),204);
      const verifier=randomBytes(32).toString('base64url');
      const redirect_uri=width===390?portal:stable;
      const state=width===390?'s'.repeat(757):randomUUID();
      await page.route(redirect_uri+'?*',route=>route.fulfill({body:'fixture'}));
      const params=new URLSearchParams({client_id,redirect_uri,state,response_type:'code',code_challenge_method:'S256',
        code_challenge:createHash('sha256').update(verifier).digest('base64url'),
        scope:(edit?'documents:read documents:write documents:edit':'documents:read')+' mail:read mail:draft mail:send repository:read'+(edit?' repository:write':'')+' storage:read'+(team?'':' storage:write')});
      if (!team) {
        await page.route(origin+'/api/personal-mail',route=>route.fulfill({json:{connections:[
          {provider:'bizbee',address:'fixture@example.invalid',mcpEnabled:true,sendEnabled:edit,attachmentEnabled:false},
          {provider:'bizbee',address:'blocked@example.invalid',mcpEnabled:false,sendEnabled:false},
        ]}}));
        await page.route(origin+'/api/personal-mail/sending',route=>route.fulfill({json:{bizbee:true}}));
      }
      await page.goto(origin+'/api/oauth/authorize?'+params);
      const card=page.locator('.oauth-card');
      await card.waitFor();
      await page.locator('html[lang="'+locale.slice(0,2)+'"]').waitFor({state:'attached'});
      await page.locator('.oauth-shell[data-appearance="'+appearance+'"]').waitFor();
      assert.equal(await page.locator('.drive-shell').count(),0);
      assert.ok(await page.locator('.oauth-shell').evaluate(e=>getComputedStyle(e).backgroundImage.includes('login-ink-city')));
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      const approve=card.locator('.oauth-actions button').last();
      await card.locator('.oauth-scope-note').first().waitFor();
      assert.equal(await approve.innerText(),locale==='ko-KR'?'연결 승인':'Approve connection');
      assert.equal(await card.getByText(/^GitLab 프로젝트 조회$|^Read GitLab projects$|blocked@example.invalid/).count(),0);
      assert.equal(await card.getByText(/내 회사 메일|My company email/).count(),team?0:1);
      if(!team) {
        assert.equal(await card.locator('.oauth-reduced').count(),0);
        assert.equal(await card.getByText('fixture@example.invalid').count(),1);
        assert.equal(await card.getByText(/초안 작성이 가능합니다|Search, read and draft/).count(),edit?1:0);
        assert.equal(await card.getByText(/초안 작성과 발송은 꺼져|Drafting and sending are unavailable/).count(),edit?0:1);
      }
      const narrowed=edit&&role!=='editor';
      assert.equal(await approve.isDisabled(),edit&&!narrowed);
      assert.equal(await card.locator('input:checked').count(),0);
      const all=card.locator('.oauth-select-all input');
      const required=card.locator('label:not(.oauth-select-all) input:not([value])');
      assert.equal(await all.count(),1);
      assert.equal(await required.count(),edit&&!narrowed?3:0);
      const serviceKeys=['mail:read','mail:draft','mail:send','repository:read',
        ...(edit&&team?['repository:write']:[]),'storage:read',...(!team?['storage:write']:[])];
      assert.deepEqual(await card.locator('input[value]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('value'))),serviceKeys);
      if(!team){
        const storage=card.locator('label').filter({has:page.locator('input[value="storage:write"]')});
        assert.match(await storage.innerText(),/Google Drive[\s\S]*MYBOX[\s\S]*8 MiB/);
      }
      await all.check();
      assert.equal(await card.locator('input[value]:checked').count(),serviceKeys.length);
      if(edit&&!narrowed)assert.equal(await required.nth(2).isChecked(),false);
      await all.uncheck();
      assert.equal(await card.locator('input:checked').count(),0);
      if(process.env.CIBO_CONSENT_PREVIEW) await page.screenshot({path:process.env.CIBO_CONSENT_PREVIEW+'/'+[role,edit,locale,appearance,width].join('-')+'.png',fullPage:true});
      if(edit&&!narrowed){
        await required.nth(0).check();
        assert.ok(await approve.isDisabled());
        await required.nth(1).check();
        assert.ok(await approve.isEnabled());
      }
      if(narrowed&&team) assert.ok(await card.locator('.oauth-reduced').innerText());
      const sendBox=card.locator('input[value="mail:send"]');
      assert.ok(await sendBox.isDisabled());
      const limited=!edit && locale==='en-US' && width===390;
      for(const key of limited?['mail:read']:['mail:read','mail:draft','mail:send','repository:read'])
        await card.locator('input[value="'+key+'"]').check();
      if(team&&!limited){
        const requestCommit=card.locator('input[value="repository:write"]');
        if(edit) assert.ok(await requestCommit.isDisabled());
        else assert.equal(await requestCommit.count(),0);
        await card.locator('input[value="storage:read"]').check();
        if(edit) await requestCommit.check();
      }
      await approve.click();
      await page.waitForURL(url=>url.searchParams.get('state')===state&&url.origin==='https://chatgpt.com');
      const query=new URL(page.url()).searchParams;
      {
        const response=await page.request.post(origin+'/api/oauth/token',{form:{
          client_id,redirect_uri,code:query.get('code')!,code_verifier:verifier,grant_type:'authorization_code'}});
        assert.equal(response.status(),200);
        const token=await response.json();
        assert.equal(token.scope,limited?'documents:read mail:read':edit&&!narrowed ? params.get('scope') : 'documents:read mail:read mail:draft mail:send repository:read'+(team?(edit?' repository:write storage:read':' storage:read'):''));
        const client=new Client({name:'consent-test',version:'1'});
        await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{
          requestInit:{headers:{Authorization:'Bearer '+token.access_token}}}));
        const names=(await client.listTools()).tools.map(x=>x.name);
        for(const name of ['list_mail_accounts','search_mail','read_mail'])
          assert.ok(names.includes(name),name);
        for(const name of ['list_gitlab_projects','prepare_mail_draft','send_approved_mail'])
          assert.ok(names.includes(name),name);
        for(const name of ['prepare_google_svn_commit','search_label_evidence','get_label_context','list_google_svn_bindings'])
          assert.equal(names.includes(name),team,name);
        const status=await readResult(client);
        assert.deepEqual(status.grantedServiceScopes,
          token.scope.split(' ').filter((item:string)=>!item.startsWith('documents:')));
        if(limited){
          const blocked=await client.callTool({name:'list_gitlab_projects',arguments:{}});
          assert.equal(blocked.isError,true);
          assert.match(String(blocked._meta?.['mcp/www_authenticate']),/insufficient_scope/);
        }
        assert.equal(names.includes('search_files'),team);
        assert.equal(names.includes('create_folder'),role==='editor'&&edit);
        {
          const mail=await readResult(client,'list_mail_accounts');
          assert.deepEqual(mail.connections,[]);
        }
        const grants = await (await page.request.get(origin+'/api/mcp-tokens')).json();
        assert.equal(grants.length,1);
        const revoked=await page.request.delete(origin+'/api/mcp-tokens/'+grants[0].id,{headers:{Origin:origin}});
        assert.equal(revoked.status(),204);
        assert.equal((await page.request.post(origin+'/api/mcp',{headers:{Authorization:'Bearer '+token.access_token}})).status(),401);
        await client.close();
      }
      console.log(locale,appearance,width,role,edit?'edit':'read',narrowed?'team writes excluded':'authorized');
      await page.close();
    }
  }
});
