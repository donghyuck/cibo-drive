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
import { gitlabRead } from './gitlab.js';

test(
  'GitLab private connection, project mapping, browsing and live agent revocation',
  { timeout: 60000 },
  async (t) => {
    const connectionString = process.env.DATABASE_URL!;
    for (const value of [connectionString, process.env.S3_ENDPOINT!])
      assert.ok(['localhost', '127.0.0.1'].includes(new URL(value).hostname));
    const schema = 'gitlab_' + randomUUID().replaceAll('-', '');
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
      CIBO_GITLAB_ORIGINS:'',
      CIBO_GOOGLE_DRIVE_CLIENT_SECRET: 'fixture-secret',
    };
    const storage = objectStorage(env, db);
    t.after(() => storage.closeStorage());
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

await assert.rejects(gitlabRead(new URL('https://127.0.0.1/api/v4/user'),''),{status:502});
const host='https://gitlab.example.test';
const project={id:32,path_with_namespace:'team/goe',default_branch:'main'};
const token='synthetic-'+randomUUID();
const visited:string[]=[];
let pause=false;
const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();
app.use('/api',driveRouter({...storage,db,origin,serverEnv:env,clientId:'test',masterSubject:'owner',
  verify:async subject=>({subject,email:subject+'@example.test'}),
  gitlabRead:async(url,secret)=>{
    assert.equal(url.origin,host);
    if(!secret){assert.equal(url.pathname,'/api/v4/user');return {body:{reachable:true}}}
    assert.ok(secret===token||secret==='wide-token');
    const endpoint=url.pathname.slice('/api/v4/'.length);visited.push(endpoint);
    if(endpoint==='user')return {body:{id:77,username:'tester'}};
    if(endpoint==='personal_access_tokens/self')return {body:{scopes:secret===token?['read_api']:['api']}};
    if(endpoint==='groups')return {body:[{id:7,full_path:'team'}]};
    if(endpoint==='projects'||endpoint==='groups/7/projects')return {body:[project]};
    if(endpoint==='projects/32')return {body:project};
    const mr={iid:65,project_id:32,state:'merged',target_branch:'develop',sha:'a'.repeat(40),description:'Closes #42\n## Acceptance Criteria\n| mobile | 일부 | 확인 필요 |\n## Validation\nverify: OK'};
    if(endpoint==='projects/32/pipelines'&&url.searchParams.has('sha')){
      assert.equal(url.searchParams.get('sha'),mr.sha);return {body:[]};
    }
    if(endpoint==='projects/32/pipelines/13')return {body:{id:13,project_id:32,sha:'b'.repeat(40),status:'success'}};
    if(endpoint==='projects/32/pipelines/13/test_report_summary')return {body:{total:{count:7,success:5,failed:1,skipped:1,error:0},private_field:secret}};
    if(endpoint==='projects/32/issues/42')return {body:{project_id:32,iid:42,title:'New dashboard',state:'closed',description:'## Acceptance Criteria\n- [ ] mobile'}};
    if(endpoint==='projects/32/issues/42/closed_by')return {body:[mr]};
    if(endpoint==='projects/32/merge_requests/65')return {body:mr};
    if(endpoint==='projects/32/repository/branches/develop')return {body:{commit:{id:'d'.repeat(40)}}};
    if(endpoint==='projects/32/merge_requests/65/diffs')return {body:[{new_path:'src/guide.js',diff:'+function showUserGuide() {'}]};
    if(endpoint==='projects/32/repository/files/src%2Fguide.js'){
      assert.equal(url.searchParams.get('ref'),'d'.repeat(40));
      return {body:{file_path:'src/guide.js',encoding:'base64',content:Buffer.from('function showUserGuide() {\n'+secret).toString('base64')}};
    }
    if(endpoint==='projects/32/repository/commits')return {body:[{id:'abc12345',title:'Dashboard',message:'Dashboard order',private_field:secret}]};
    if(endpoint==='projects/32/repository/tree')return {body:[{id:'abc',type:'blob',name:'README.md',path:'README.md'}]};
    if(endpoint==='projects/32/repository/files/README.md'){
      if(pause){started.resolve();await gate.promise}
      return {body:{encoding:'base64',file_path:'README.md',size:5,content:Buffer.from('hello').toString('base64'),private_field:secret}};
    }
    assert.ok(endpoint.startsWith('projects/32/'));
    return {body:[{id:1,title:'Sample',private_field:secret}]};
  }}));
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

await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'editor' FROM user_acnt WHERE oidc_subject='other' ON CONFLICT DO NOTHING");
for(const c of [owner,other])await c.request.post(origin+'/api/teams/active',{headers,data:{spaceId:1}});
const url=origin+'/api/gitlab';
const send=(route:string,data:object)=>owner.request.post(url+route,{data,headers});
assert.equal((await send('/connections',{origin:'http://unapproved.test',token})).status(),400);
assert.equal(visited.length,0);
assert.equal((await send('/connections',{origin:host,token:'wide-token'})).status(),403);
const label=await (await owner.request.post(origin+'/api/labels',{headers,data:{label:{name:'경기도교육청',aliases:['GOE'],color:'blue',inherit:true,description:''}}})).json();
const page=await owner.newPage();page.setDefaultTimeout(5000);
await page.route('https://**',route=>route.abort());
const btn=(name:string)=>page.getByRole('button',{name,exact:true});
const shot=async(name:string)=>{if(process.env.GDRIVE_SCREENSHOTS)await page.screenshot({path:process.env.GDRIVE_SCREENSHOTS+'/gitlab-'+name+'.png'})};
try{
await page.goto(origin);
await page.locator('#desktop-sidebar').getByRole('button',{name:'플러그인',exact:true}).click();
const version=page.getByRole('region',{name:'버전 관리',exact:true});
await version.getByText('Apache Subversion (SVN)',{exact:true}).waitFor();
await version.getByRole('button',{name:'GitLab 연결',exact:true}).waitFor();
await shot('version');
await btn('GitLab 연결').click();await page.getByLabel('서버',{exact:true}).fill(host);await shot('connect');
await btn('토큰 없이 서버 연결 확인').click();await btn('서버 응답 확인됨').waitFor();
await page.getByLabel('개인 액세스 토큰',{exact:true}).fill(token);
await btn('확인 후 연결').click();
await page.getByLabel('탐색 대상').selectOption('groups');await btn('찾기').click();
await btn('프로젝트 보기').click();await btn('프로젝트 연결').click();
await page.getByLabel('공통 라벨 검색').fill('GOE');
await btn('경기도교육청').click();
await page.locator('.gl-tabs button[aria-pressed=true]').filter({hasText:'경기도교육청'}).waitFor();
const catalog=await (await owner.request.get(url)).json();
assert.ok(!JSON.stringify(catalog).includes(token));
assert.ok(!(await db.query('SELECT sealed_token FROM gitlab_connection')).rows[0].sealed_token.includes(token));
const bindingId=catalog.projects[0].bindingId;
assert.deepEqual(catalog.projects[0].labels,[label.id]);
assert.equal(catalog.projects[0].reviewEnabled,false);
assert.deepEqual((await (await other.request.get(url)).json()).projects,[]);
assert.equal((await other.request.post(url+'/read',{headers,data:{bindingId,kind:'tree'}})).status(),404);
const bearer=(await (await owner.request.post(origin+'/api/mcp-tokens',{headers,data:{name:'gl-test'}})).json()).token;
const call=async(name:string,args:object={})=>(await owner.request.post(origin+'/api/mcp',{headers:{Authorization:'Bearer '+bearer,Accept:'application/json, text/event-stream'},data:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}})).json().then(x=>x.result);
const file={bindingId,kind:'file',path:'README.md'};
assert.ok((await call('read_gitlab_project',file)).isError);
page.once('dialog',d=>d.accept());
await page.getByRole('switch',{name:'team/goe 에이전트 조회'}).click();
await page.getByRole('switch',{checked:true}).waitFor();
await btn('라벨 닫기').click();
await btn('라벨 변경').click();
await page.getByRole('button',{name:'경기도교육청',pressed:true}).waitFor();
await shot('settings');
await btn('프로젝트 조회').click();
await page.getByRole('dialog').getByRole('button',{name:/README.md/}).click();
await page.getByText('hello',{exact:true}).waitFor();await shot('linked');await page.keyboard.press('Escape');await page.getByRole('dialog').waitFor({state:'hidden'});
assert.equal((await call('list_gitlab_projects')).structuredContent.projects.length,1);
assert.equal((await call('get_label_context',{label:'GOE'})).structuredContent.gitlab[0].bindingId,bindingId);
const ciArgs={project:'team/goe',issueNumbers:[42],pipelineIds:[13]};
const ci=await call('inspect_gitlab_ci',ciArgs);
assert.equal(ci.structuredContent.issues[0].ci.state,'pipeline_not_found');
assert.equal(ci.structuredContent.issues[0].ci.tests,undefined);
assert.equal(ci.structuredContent.pipelines[0].ci.tests.failed,1);
assert.equal(ci.structuredContent.pipelines[0].ci.status,'success');
assert.ok(!JSON.stringify(ci).includes(token));
assert.equal(ci.structuredContent.issues[0].acceptance,undefined);
const audited=await call('inspect_gitlab_ci',{...ciArgs,includeAcceptance:true});
const condition=audited.structuredContent.issues[0].acceptance.criteria[0];
assert.equal(condition.decision,'partial');
assert.equal(condition.manual,'pending');
assert.equal(condition.automation.ciResult,'unconfirmed');
assert.ok(!JSON.stringify(audited).includes(token));
const auditArgs={label:'GOE',weekly:{mode:'wbs_gitlab',start:'2026-12-21',end:'2026-12-27',verifyIssues:{project:'goe',numbers:[42]}}};
const audit=await call('search_label_evidence',auditArgs);
const mapping=audit.structuredContent.weekly.issueMapping[0];
assert.equal(mapping.tracking,'wbs_unverified');
assert.equal(mapping.review.implementation,'source_verified');
assert.equal(mapping.review.requiresReview,true);
assert.equal(mapping.review.mr.iid,65);
assert.match(mapping.review.source.files[0].url,/guide.js#L1$/);
assert.ok(!JSON.stringify(audit).includes(token));
const labelArgs={label:'GOE',gitlab:{terms:['dashboard']}};
const integrated=await call('search_label_evidence',labelArgs);
assert.match(JSON.stringify(integrated.structuredContent),/team\/goe\/-\/commit\/abc12345/);
assert.ok(!JSON.stringify(integrated).includes(token));
const found=await call('read_gitlab_project',file);
assert.equal(found.structuredContent.items[0].text,'hello');
assert.ok(!JSON.stringify(found).includes(token));
for(const kind of ['tree','branches','search','commits','commit','diff','issues','issue','merge_requests','merge_request','pipelines','pipeline','wikis','wiki']){
 const response=await call('read_gitlab_project',{bindingId,kind,query:'sample',iid:1,sha:'abcdef12',path:'spec'});
 assert.ok(!response.isError,kind);assert.ok(!JSON.stringify(response).includes(token));
}
assert.equal((await send('/read',{...file,path:'../etc/passwd'})).status(),400);
pause=true;const pending=call('read_gitlab_project',file);await started.promise;
await owner.request.put(url+'/projects/'+bindingId,{headers,data:{labels:[label.id],reviewEnabled:false}});
gate.resolve();assert.ok((await pending).isError);
assert.deepEqual((await call('list_gitlab_projects')).structuredContent.projects,[]);
assert.ok(!JSON.stringify(await call('search_label_evidence',labelArgs)).includes('abc12345'));
assert.ok((await call('inspect_gitlab_ci',ciArgs)).isError);
assert.ok(!JSON.stringify(await call('search_label_evidence',auditArgs)).includes('guide.js'));
assert.equal((await owner.request.delete(url+'/connections/'+catalog.accounts[0].id,{headers})).status(),204);
assert.equal((await db.query('select count(*)::int n from gitlab_project_label')).rows[0].n,0);
// New independent account, no team membership, direct server address, web and MCP.
const personal=await browser.newContext({locale:'ko-KR'});
await personal.request.post(origin+'/api/login',{headers,data:{credential:'personal'}});
await db.query("UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='personal'");
const personalPage=await personal.newPage();personalPage.setDefaultTimeout(5000);
await personalPage.route('https://**',route=>route.abort());
await personalPage.goto(origin);
await personalPage.locator('.drive-overview[data-personal-only]').waitFor();
await personalPage.locator('#desktop-sidebar').getByRole('button',{name:'플러그인',exact:true}).click();
await personalPage.getByRole('button',{name:'GitLab 연결',exact:true}).click();
await personalPage.getByLabel('서버',{exact:true}).fill(host);
await personalPage.getByRole('button',{name:'토큰 없이 서버 연결 확인',exact:true}).click();
await personalPage.getByRole('button',{name:'서버 응답 확인됨',exact:true}).waitFor();
await personalPage.getByLabel('개인 액세스 토큰',{exact:true}).fill(token);
await personalPage.getByRole('button',{name:'확인 후 연결',exact:true}).click();
await personalPage.getByRole('button',{name:'찾기',exact:true}).click();
await personalPage.getByRole('button',{name:'프로젝트 연결',exact:true}).click();
await personalPage.getByText('개인 프로젝트',{exact:true}).waitFor();
const personalCatalog=await (await personal.request.get(url)).json();
const personalId=personalCatalog.projects[0].bindingId;
assert.equal(personalCatalog.projects[0].personal,true);
assert.deepEqual(personalCatalog.projects[0].labels,[]);
assert.ok(!JSON.stringify(personalCatalog).includes(token));
assert.equal((await personal.request.put(url+'/projects/'+personalId,{headers,data:{labels:[label.id],reviewEnabled:true}})).status(),400);
assert.equal(await personalPage.getByRole('button',{name:'라벨 지정',exact:true}).count(),0);
await personalPage.getByRole('button',{name:'프로젝트 조회',exact:true}).click();
await personalPage.getByRole('dialog').getByRole('button',{name:/README.md/}).click();
await personalPage.getByText('hello',{exact:true}).waitFor();
await personalPage.keyboard.press('Escape');
assert.equal((await owner.request.post(url+'/read',{headers,data:{bindingId:personalId,kind:'tree'}})).status(),404);
const personalBearer=await (await personal.request.post(origin+'/api/mcp-tokens',{headers,data:{name:'personal-gitlab'}})).json();
const invoke=async(bearer:string,method:string,params:object={})=>(await personal.request.post(origin+'/api/mcp',{headers:{Authorization:'Bearer '+bearer,Accept:'application/json, text/event-stream'},data:{jsonrpc:'2.0',id:1,method,params}})).json();
const list=(await invoke(personalBearer.token,'tools/list')).result.tools;
assert.deepEqual(list.map((tool:{name:string})=>tool.name).sort(),['connection_status','inspect_gitlab_ci','list_gitlab_projects','read_gitlab_project']);
const personalCi=async()=> (await invoke(personalBearer.token,'tools/call',{name:'inspect_gitlab_ci',arguments:ciArgs})).result;
assert.ok((await personalCi()).isError);
const personalFile={bindingId:personalId,kind:'file',path:'README.md'};
assert.ok((await invoke(personalBearer.token,'tools/call',{name:'read_gitlab_project',arguments:personalFile})).result.isError);
personalPage.once('dialog',d=>d.accept());
await personalPage.getByRole('switch',{name:'team/goe 에이전트 조회'}).click();
await personalPage.getByRole('switch',{checked:true}).waitFor();
assert.equal((await invoke(personalBearer.token,'tools/call',{name:'read_gitlab_project',arguments:personalFile})).result.structuredContent.items[0].text,'hello');
assert.equal((await personalCi()).structuredContent.pipelines[0].ci.tests.count,7);
const verifier='a'.repeat(64);
const auth={client_id:'cibo-chatgpt',response_type:'code',redirect_uri:'https://chatgpt.com/connector_platform_oauth_redirect',state:'test-state',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',scope:'documents:read',resource:origin+'/api/mcp'};
const elevated=await personal.request.post(origin+'/api/oauth/approve',{headers,data:{...auth,approve:true,spaceId:null,serviceScopes:['repository:read']}});
assert.equal(elevated.status(),400);
const badDependency=await personal.request.post(origin+'/api/oauth/approve',{headers,data:{...auth,scope:'documents:read mail:read mail:draft mail:send',serviceScopes:['mail:send'],approve:true,spaceId:null}});
assert.equal(badDependency.status(),400);
const consent=await personal.request.post(origin+'/api/oauth/approve',{headers,data:{...auth,scope:'documents:read repository:read',serviceScopes:['repository:read'],approve:true,spaceId:null}});
assert.equal(consent.status(),200);
const code=new URL((await consent.json()).redirect).searchParams.get('code')!;
const redeem=await personal.request.post(origin+'/api/oauth/token',{form:{client_id:auth.client_id,resource:auth.resource,grant_type:'authorization_code',code,redirect_uri:auth.redirect_uri,code_verifier:verifier}});
assert.equal(redeem.status(),200);
const oauth=await redeem.json();
assert.equal(oauth.scope,'documents:read repository:read');
const limited=(await invoke(oauth.access_token,'tools/list')).result.tools;
assert.ok(!limited.some((tool:{name:string})=>tool.name==='search_mail'));
const deniedMail=await invoke(oauth.access_token,'tools/call',{name:'list_mail_accounts'});
assert.ok(deniedMail.error || deniedMail.result?.isError);
assert.equal((await invoke(oauth.access_token,'tools/call',{name:'list_gitlab_projects'})).result.structuredContent.projects[0].bindingId,personalId);
assert.ok((await call('read_gitlab_project',personalFile)).isError);
const refresh=await personal.request.post(origin+'/api/oauth/token',{form:{client_id:auth.client_id,resource:auth.resource,grant_type:'refresh_token',refresh_token:oauth.refresh_token}});
assert.equal(refresh.status(),200);
const refreshed=await refresh.json();
assert.equal((await invoke(refreshed.access_token,'tools/call',{name:'list_gitlab_projects'})).result.structuredContent.projects[0].bindingId,personalId);
assert.equal((await personal.request.post(origin+'/api/oauth/approve',{headers,data:{...auth,scope:'documents:read documents:write',approve:true,approveWrite:true,spaceId:null}})).status(),403);
await personal.request.put(url+'/projects/'+personalId,{headers,data:{labels:[],reviewEnabled:false}});
assert.ok((await invoke(refreshed.access_token,'tools/call',{name:'read_gitlab_project',arguments:personalFile})).result.isError);
await personal.request.delete(origin+'/api/mcp-tokens/'+personalBearer.id,{headers});
assert.equal((await personal.request.post(origin+'/api/mcp',{headers:{Authorization:'Bearer '+personalBearer.token,Accept:'application/json, text/event-stream'},data:{jsonrpc:'2.0',id:1,method:'tools/list'}})).status(),401);
await db.query("UPDATE user_acnt SET acnt_stts_cd='pending' WHERE oidc_subject='personal'");
assert.equal((await personal.request.get(url)).status(),403);
assert.equal((await personal.request.post(origin+'/api/mcp',{headers:{Authorization:'Bearer '+refreshed.access_token,Accept:'application/json, text/event-stream'},data:{jsonrpc:'2.0',id:1,method:'tools/list'}})).status(),403);
await personal.close();

}catch(e){await shot('failure');throw e}
});
