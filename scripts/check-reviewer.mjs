import {oauthProtocolRoutes} from '../apps/api/dist/mcp-oauth.js';
import express from 'express';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {reviewer,reviewSender} from '../apps/api/dist/reviewer.js';
const origin='https://cibo-drive.duckdns.org',email='mcp-review@theaicompany.org';
const password=randomBytes(32).toString("base64url");
let code,cookie='';
const app=express();
app.use('/api', reviewer(origin,async (to,value)=>{
  assert.equal(to,email);
  code=value;
  if(process.env.CIBO_SELF_CHECK==='yes'){code=undefined;await selfCheck(value);}
},createHash('sha256').update(password).digest('hex')));
app.use('/api/oauth',oauthProtocolRoutes({origin}));
const server=app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const url='http://127.0.0.1:'+server.address().port+'/api';
async function request(path,data,status=200,token){
 const res=await fetch(url+path,{redirect:'manual',method:data?'POST':'GET',
 headers:{origin,cookie,...(token?{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'}:{})},
 body:token?JSON.stringify(data):data?new URLSearchParams(data):undefined});
 assert.equal(res.status,status,path.split('?')[0]);
 if(res.headers.has('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
 return status===303?new URL(res.headers.get('location')).searchParams:res.text();
}
try{
 const login='/oauth/reviewer';
 const page=await fetch(url+login);
 assert.equal(page.headers.get('referrer-policy'),'strict-origin');
 for(const caller of ['null','https://example.invalid']){
   const rejected=await fetch(url+login+'/sign-in',{method:'POST',headers:{origin:caller},body:new URLSearchParams({username:'atlas-review',password})});
   assert.equal(rejected.status,403);
   assert.equal(rejected.headers.has('set-cookie'),false);
 }
 await request(login,{email:'invalid@example.invalid'},403);
 await request(login,{email});
 await request(login,{email},429);
 const verify=login+'/verify';
 await request(verify,{code:'invalid'},403);
 await request(verify,{code});
 await request(verify,{code},403);
 await request(login+'/logout',{});
 await request(login+'/sign-in',{username:'atlas-review',password:'wrong'},403);
 await request(login+'/sign-in',{username:'atlas-review',password});
 async function connect(scope,deny=false,client_id='cibo-chatgpt',redirect_uri='https://chatgpt.com/connector/oauth/PlsfTqf2suSu'){
 const otherClient=client_id==='cibo-chatgpt'?'cibo-codex':'cibo-chatgpt';
 const code_verifier=randomBytes(32).toString('base64url');
 const args={scope,redirect_uri,client_id,response_type:'code',state:'test',code_challenge_method:'S256',code_challenge:createHash('sha256').update(code_verifier).digest('base64url')};
 await request('/oauth/authorize?'+new URLSearchParams({...args,client_id:otherClient}),null,400);
 const html=await request('/oauth/authorize?'+new URLSearchParams(args));
 for(const item of scope.split(' '))assert.ok(html.includes('<li>'+item+'</li>'));
 const ticket=html.match(/name=ticket value="([^"]+)"/)[1];
 const response=await request(login+'/consent',{ticket,...(deny?{deny:'1'}:{})},303);
 assert.equal(response.get('iss'),origin);
 if(deny)return assert.equal(response.get('error'),'access_denied');
 const body={scope:scope.split(' ').reverse().join(' '),grant_type:'authorization_code',client_id,redirect_uri,code_verifier,code:response.get('code')};
 await request('/oauth/token',{...body,code_verifier:'wrong'},400);
 await request('/oauth/token',{...body,client_id:otherClient},400);
 const grant=JSON.parse(await request('/oauth/token',body));
 await request('/oauth/token',body,400);
 assert.equal(grant.scope,scope);
 const refresh={grant_type:'refresh_token',client_id,refresh_token:grant.refresh_token};
 await request('/oauth/token',{...refresh,client_id:otherClient},400);
 const rotated=JSON.parse(await request('/oauth/token',refresh));
 await request('/oauth/token',refresh,400);
 return rotated.access_token;
 }
 const call=async(token,name,args={})=>{
   const packet=JSON.parse(await request('/mcp',{jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:args}:{}},200,token));
   if(!name)return packet.result.tools;
   if(packet.error||packet.result.isError)throw Error(packet.error?.message??packet.result.content[0].text);
   return JSON.parse(packet.result.content[0].text).result;
 };
 // A previously valid demo cookie can outlive an API restart.
 const stale='__Host-cibo-review=demo_'+randomBytes(32).toString('base64url');
 cookie=stale;
 const stable='https://chatgpt.com/connector_platform_oauth_redirect';
 const query=new URLSearchParams({client_id:'cibo-chatgpt',redirect_uri:stable,resource:origin+'/api/mcp',
   scope:'documents:read',response_type:'code',state:'resume-test',code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url')});
 const expired=await request('/oauth/authorize?'+query);
 assert.ok(!expired.includes('resume-test')&&!expired.includes('Allow sample access'));
 const resume=expired.match(/name=resume value="([^"]+)"/)[1];
 const credentials={username:'atlas-review',password,resume};
 cookie='';
 await request(login+'/sign-in',credentials,403);
 cookie=stale;
 const consentPage=await request(login+'/sign-in',credentials);
 assert.ok(consentPage.includes('<li>documents:read</li>')&&!consentPage.includes('mail:read'));
 const renewed=cookie;
 cookie=stale;
 await request(login+'/sign-in',credentials,403);
 cookie=renewed;
 const ticket=consentPage.match(/name=ticket value="([^"]+)"/)[1];
 const denied=await request(login+'/consent',{ticket,deny:'1'},303);
 assert.equal(denied.get('state'),'resume-test');
 assert.equal(denied.get('error'),'access_denied');
 await request(login+'/consent',{ticket},403);
 await connect('documents:read',false,'cibo-chatgpt',stable);
 console.log('PASS expired-session recovery, browser binding, replay, explicit denial, stable web callback');
 const suffix=createHash('sha256').update(origin+'/api/mcp').digest('base64url').slice(0,12);
 for(const path of ['/callback','/callback/'+suffix]){
   const uri='http://127.0.0.1:48765'+path;
   const input={client_name:'Codex',application_type:'native',redirect_uris:[uri],
     grant_types:['authorization_code','refresh_token'],response_types:['code'],
     token_endpoint_auth_method:'none',scope:'documents:read'};
   const register=async (data,status)=>{
     const r=await fetch(url+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
     assert.equal(r.status,status);return r.json();
   };
   for(const bad of [{redirect_uris:['https://example.org/callback']},{redirect_uris:[uri+'?x']},
     {redirect_uris:[uri,uri]}, {scope:'documents:read mail:read'}, {client_id:'cibo-chatgpt'},
     {redirect_uris:['http://127.0.0.1:50000/callback/aaaaaaaaaaaa']},{token_endpoint_auth_method:'client_secret_basic'}])
     await register({...input,...bad},400);
   const registered=await register(input,201);
   assert.equal(registered.client_id,'cibo-codex');
   assert.equal(registered.client_secret,undefined);
   const local=await connect(registered.scope,false,registered.client_id,uri);
   assert.ok((await call(local)).some(t=>t.name==='search_passages'));
   await assert.rejects(call(local,'search_mail'),/not found/);
 }
 const base=await connect('documents:read');
 const challenge=async(token,name,args,scope)=>{
   const packet=JSON.parse(await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},200,token));
   assert.equal(packet.result?.isError,true,name);
   const value=packet.result._meta['mcp/www_authenticate'][0];
   assert.match(value,/error="insufficient_scope", error_description="[^"]+"/);
   assert.ok(value.endsWith('scope="'+scope+'"'),value);
 };
 const basic=await call(base);
 assert.ok(!basic.some(t=>t.name.startsWith('request_')));
 await challenge(base,'list_mail_accounts',{},'documents:read mail:read');
 await challenge(base,'list_mybox_folders',{},'documents:read storage:read');
 await challenge(base,'list_gitlab_projects',{},'documents:read repository:read');
 await connect('documents:read mail:read',true);
 await challenge(base,'list_mail_accounts',{},'documents:read mail:read');
 const mail=await connect('documents:read mail:read',false,'cibo-chatgpt',stable);
 const demoId=(await call(mail,'list_mail_accounts')).connections[0].id;
 const minimalDraft={connectionId:demoId,mode:'new',to:['pilot@example.invalid'],subject:'Atlas pilot',body:'Please confirm the revised schedule.'};
 await challenge(mail,'prepare_mail_draft',minimalDraft,'documents:read mail:read mail:draft');
 const draftOnly=await connect('documents:read mail:read mail:draft');
 assert.equal((await call(draftOnly,'prepare_mail_draft',minimalDraft)).state,'pending');
 await challenge(draftOnly,'list_google_svn_bindings',{},'documents:read mail:read mail:draft repository:read storage:read');
 const readAll=await connect('documents:read mail:read mail:draft repository:read storage:read');
 assert.equal((await call(readAll,'inspect_gitlab_ci',{project:'atlas/pilot',pipelineIds:[7]})).status,'passed');
 assert.deepEqual(await call(readAll),basic);
 console.log('PASS incremental reading, draft, comparison, no send/write, stable discovery');
 const combined=await connect('documents:read mail:read storage:read');
 assert.equal((await call(combined,'list_mybox_folders')).folders[0].name,'Atlas Demo');
 assert.equal((await call(combined,'list_mail_accounts')).connections[0].address,'atlas@example.invalid');
 const all='documents:read mail:read mail:draft mail:send repository:read repository:write storage:read';
 await connect(all,true);
 const full=await connect(all);
 const tools=await call(full);
 assert.deepEqual(tools,basic);
 for(const t of tools)assert.equal(t._meta.securitySchemes[0].type,'oauth2',t.name);
 const required=name=>tools.find(t=>t.name===name)._meta.securitySchemes[0].scopes;
 assert.deepEqual(required('search_passages'),['documents:read']);
 assert.deepEqual(required('prepare_mail_draft'),['documents:read','mail:read','mail:draft']);
 assert.deepEqual(required('browse_mybox'),['documents:read','storage:read']);
 const status=await call(full,'connection_status');
 assert.equal(status.scopes.length,7);
 const plans=await call(base,'search_passages',{question:'Atlas pilot start date'});
 assert.match(plans[0].text,/15 March 2027/);
 const comparison=await call(base,'search_comparison_evidence',{questions:['Atlas initial duration','Atlas revised duration']});
 assert.match(comparison[0].text,/two weeks/);assert.match(comparison[1].text,/three weeks/);
 for(const [i,plan] of comparison.entries())assert.equal(plan.url,origin+'/api/reviewer/atlas/'+i);
 const account=(await call(full,'list_mail_accounts')).connections[0];
 const connectionId=account.id;
 const header=(await call(full,'search_mail',{connectionId,query:'Atlas pilot approval'}))[0];
 assert.equal(header.subject,'Atlas pilot approval');
 assert.deepEqual(await call(full,'search_mail',{connectionId,query:'Nonexistent'}),[]);
 const draft={connectionId,mode:'new',to:['pilot@example.invalid'],subject:'Atlas pilot',body:'Please confirm the revised schedule.'};
 await assert.rejects(call(full,'prepare_mail_draft',{...draft,to:['other@example.invalid']}));
 const pending=await call(full,'prepare_mail_draft',draft);
 assert.equal(pending.state,'pending');
 const signIn={username:'atlas-review',password};
 const upload=async(name,text,status)=>{
   const data=new FormData();
   data.set('file',new Blob([text]),name);
   const response=await fetch(url+login+'/files',{method:'POST',redirect:'manual',headers:{origin,cookie},body:data});
   assert.equal(response.status,status);
 };
 const first=cookie;
 assert.match(await request(login),/Atlas team drive/);
 assert.equal(first,cookie);
 await upload('test.html','test',400);
 await upload('large.txt','x'.repeat(16385),400);
 await upload('memo.txt','cibosample28 <script>alert(1)</script>',303);
 await upload('memo.txt','different',409);
 assert.match(await request(login),/memo.txt/);
 const lookup=token=>call(token,'search_passages',{question:'cibosample28'});
 const [hit]=await lookup(base);
 assert.equal(hit.name,'memo.txt');
 const route=new URL(hit.url).pathname.slice(4);
 assert.match(await request(route),/&lt;script&gt;/);
 cookie='';
 await request(route,null,404);
 await upload('bad.txt','test',401);
 await request(login+'/sign-in',signIn);
 const second=await connect('documents:read');
 assert.deepEqual(await lookup(second),[]);
 await request(route,null,404);
 await upload('memo.txt','another sample',303);
 await request(login+'/logout',{});
 await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},401,second);
 cookie=first;
 assert.equal((await lookup(full)).length,1);
 console.log('PASS assigned team drive, same-session return, upload, search, escape, cross-session isolation');
 const approve=async(item,decision)=>{
   const path=new URL(item.approvalUrl).pathname.slice(4);
   const owner=cookie;
   cookie='';
   await request(login+'/sign-in',signIn);
   await request(path,null,404);
   await request(path,{decision},409);
   await request(login+'/logout',{});
   cookie=owner;
   assert.match(await request(path),/Approve simulation/);
   await request(path,{decision});
   await request(path,{decision},409);
 };
 await approve(pending,'yes');
 const approved=await call(full,'get_mail_draft_status',{id:pending.id});
 assert.equal(approved.state,'simulated');assert.equal(approved.externalChanges,false);
 await assert.rejects(call(full,'send_approved_mail'),/not found/);
 const folder=(await call(full,'list_mybox_folders')).folders[0];
 const {drive,root}=folder;
 const file=(await call(full,'browse_mybox',{drive,root}))[0];
 const contents=await call(full,'read_mybox_file',{drive,root,item:file.item,encoding:'text'});
 const binding=(await call(full,'list_google_svn_bindings'))[0];
 const change=(await call(full,'review_google_svn_changes',{bindingId:binding.bindingId}))[0];
 assert.equal(contents,change.googleDrive);assert.match(change.svn,/two weeks/);
 const proposal=await call(full,'prepare_google_svn_commit',{bindingId:binding.bindingId,fileIds:[change.fileId],message:'Review pilot duration'});
 const ref={requestId:proposal.requestId};
 await approve(await call(full,'approve_google_svn_commit',ref),'no');
 assert.equal((await call(full,'get_google_svn_commit_status',ref)).state,'declined');
 const project=(await call(full,'list_gitlab_projects')).projects[0];
 const ci=await call(full,'inspect_gitlab_ci',{project:project.project,pipelineIds:[7]});
 assert.equal(ci.status,'passed');

 assert.ok(tools.every(t=>t.annotations.openWorldHint===false));
 console.log('PASS 5 cases, scopes',status.scopes.length,'tools',tools.length);
 console.log('PASS cross-session isolation, replay, external recipient rejection, SVN declined');
 if(process.env.ATLAS_CAPTURE==='yes')console.log(JSON.stringify({status,plans,comparison,address:account.address,header,subject:draft.subject,before:pending.state,after:approved.state,external:approved.externalChanges,folder:folder.name,change,ci}));
 await request(login+'/logout',{});
 await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},401,full);
 cookie=first;
 await request(route,null,404);
 await request(login+'/sign-in',signIn);
 const clock=Date.now;
 try{
   const start=clock();
   const live=await connect('documents:read');
   Date.now=()=>start+1790_000;
   await call(live,'connection_status');
   Date.now=()=>start+1810_000;
   await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},401,live);
   assert.match(await request(login),/Atlas team drive/);
   const end=await connect('documents:read');
   Date.now=()=>start+3601_000;
   await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},401,end);
   assert.match(await request(login),/Reviewer sign-in/);
 }finally{Date.now=clock}
 console.log('PASS simulated clock 30 min token expiry and 60 min browser expiry');
 console.log('PASS OTP, replay, consent, PKCE, rotation, Atlas, denial, mail + storage, logout');
}finally{server.close()}
async function selfCheck(value){
 const {default:pg}=await import('pg');
 const {ImapFlow}=await import('imapflow');
 const {openSecret}=await import('../scripts/recovery/storage.mjs');
 const {mailContext}=await import('../apps/api/dist/personal-mail.js');
 const {smtpEndpoint,deliver}=await import('../apps/api/dist/mail-outbox.js');
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const address='dhson@podosw.com';
 try{
 const {rows}=await db.query("SELECT * FROM personal_mail_connection WHERE provider='bizbee' AND address=$1 AND send_enabled AND mcp_enabled AND account_id=(SELECT acnt_idntfr FROM user_acnt WHERE oidc_subject=$2)",[address,process.env.CIBO_MASTER_GOOGLE_SUB]);
 assert.equal(rows.length,1);
 const auth={user:address,pass:openSecret(process.env,mailContext(rows[0]),rows[0].sealed_password)};
 const client=new ImapFlow({host:'api.mail.bizbee.co.kr',port:993,secure:true,auth,logger:false});
 await client.connect();
 try{
 await client.mailboxOpen('INBOX',{readOnly:true});
 const subject='Cibo Drive demo OTP test '+randomBytes(8).toString('hex');
 const cfg=smtpEndpoint('bizbee',process.env);
 assert.ok(cfg);
 const send=reviewSender(async()=>auth,async(config,message)=>{
   assert.deepEqual(message.mail.to,[email]);
   assert.equal(message.mail.from,address);
   assert.equal(config.host,cfg.host);
   assert.equal(message.mail.cc.length+message.mail.bcc.length,0);
   return deliver(config,{...message,mail:{...message.mail,to:[address],subject}});
 });
 await send(email,value);
 console.log('SMTP accepted');
 for(let i=0;i<12;i++){
 await new Promise(r=>setTimeout(r,2500));
 await client.noop();
 const hits=await client.search({subject,from:address},{uid:true});
 if(!hits?.length)continue;
 assert.equal(hits.length,1);
 const msg=await client.fetchOne(hits[0],{source:true},{uid:true});
 const {simpleParser}=await import('mailparser');
 const parsed=await simpleParser(msg.source);
 assert.equal(parsed.subject,subject);
 const received=parsed.text.match(/\b[0-9]{8}\b/)?.[0];
 assert.ok(received===value);
 code=received;
 console.log('IMAP received one matching code');return;
 }
 throw Error('Mail delivery timeout');
 }finally{await client.logout()}
 }finally{await db.end()}
}
