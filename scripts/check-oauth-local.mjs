import {IncomingMessage,ServerResponse} from 'node:http'
import {Socket} from 'node:net'
import {randomBytes,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {oauthProtocolRoutes,oauthConsentRoutes,oauthDiscovery} from '../apps/api/src/mcp-oauth.ts'
import {mcpEndpoint} from '../apps/api/src/user-mcp.ts'
const config=JSON.parse(execFileSync('unzip',['-p',process.argv[2],'mcp.json'])).mcpServers['cibo-drive']
const origin=new URL(config.url).origin
// In-memory test double for SQL and signed-in user. No production credentials or network.
let rotation, grant, digest, serviceScopes, originals, webCatalog=false
const db={connect:async()=>db,release(){},async query(sql,v){
 let rows=[]
 if(sql.includes('AS role_cd'))rows=[{role_cd:'viewer'}]
 if(sql.includes('AS total'))rows=[{total:0}]
 if(sql.startsWith('INSERT INTO mcp_acs_tkn'))grant=v
 if(sql.startsWith('UPDATE mcp_acs_tkn')&&grant){
  assert.deepEqual([v[0],v[1],v[5],v[4],v[6]],grant.slice(2,7))
  originals=grant[11];webCatalog=grant[7].startsWith('ChatGPT · Web 0.2.7 · ');
  serviceScopes=grant[13];assert.ok(Array.isArray(serviceScopes))
  rotation=v[3];digest=v[2];grant=null;rows=[{tkn_idntfr:1,service_scopes:serviceScopes}]
 }else if(sql.startsWith('UPDATE mcp_acs_tkn')&&v[0]===rotation&&v[4]==='cibo-chatgpt'){
   rows=[{tkn_idntfr:1,service_scopes:serviceScopes}]
 }else if(digest&&v?.[0]===digest)rows=[{status:'active',member:1,space:1,chat_client:true,web_catalog:webCatalog,originals,service_scopes:serviceScopes}]
 if(sql.includes('AS files,'))rows=[{files:0,ready:0,failed:0,pending:0}]
 return {rows,rowCount:rows.length}
}}
const settings={origin,db,serverEnv:{CIBO_STORAGE_MASTER_KEY:randomBytes(32).toString('hex')},embeddings:{model:"test"}},protocol=oauthProtocolRoutes(settings),mcp=mcpEndpoint(settings,{})
function request(router,url,body,token,accountId=1){
 return new Promise((resolve,reject)=>{
 const sock=new Socket(),req=new IncomingMessage(sock)
 req.query=Object.fromEntries(new URL(url,origin).searchParams);req.url=url;req.method=body?'POST':'GET';req.body=body
 req.headers={host:new URL(origin).host,accept:'application/json, text/event-stream','content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})}
 req.rawHeaders=Object.entries(req.headers).flat();req.httpVersion='1.1';req.push(null)
 const res=new ServerResponse(req);res.locals={user:{status:'active',id:accountId,space_id:1,role:'viewer'}}
 let raw=''
 res.set=(k,v)=>{if(typeof k==='string')res.setHeader(k,v);else for(const [key,val] of Object.entries(k))res.setHeader(key,val);return res}
 res.write=x=>{raw+=Buffer.from(x).toString();return true}
 res.end=x=>{if(x)raw+=Buffer.from(x).toString();resolve({status:res.statusCode,headers:res.getHeaders(),raw});res.emit('finish');res.emit('close')}
 res.json=x=>res.end(JSON.stringify(x));res.sendStatus=s=>{res.statusCode=s;res.end()}
 res.redirect=(s,url)=>{res.statusCode=s;res.end(url)}
 router(req,res,e=>reject(e||Error('unmatched route')))
 })
}
const rpc=(method,token,params={})=>request(mcp,'/',{id:1,jsonrpc:'2.0',method,params:method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}:params},token)
const denied=await rpc('initialize');assert.equal(denied.status,401)
const meta=new URL(denied.headers['www-authenticate'].match(/resource_metadata="([^"]+)"/)[1])
assert.equal(JSON.parse((await request(oauthDiscovery(origin),meta.pathname.slice('/.well-known'.length))).raw).resource,config.url)
const metadata=JSON.parse((await request(oauthDiscovery(origin),'/oauth-authorization-server')).raw)
assert.equal(metadata.authorization_endpoint,origin+'/api/oauth/authorize')
assert.equal(metadata.token_endpoint,origin+'/api/oauth/token')
assert.equal(metadata.registration_endpoint,origin+'/api/oauth/register')
const auth=config.extensions['com.openai'].auth
assert.equal(auth.resource,config.url)
assert.equal(auth.authorizationServerBase,metadata.issuer)
assert.equal(auth.authorizationUrl,metadata.authorization_endpoint)
assert.equal(auth.tokenUrl,metadata.token_endpoint)
assert.deepEqual(auth.baseScopes,['documents:read'])
assert.deepEqual(auth.defaultScopes,auth.baseScopes)
assert.equal(auth.client.clientId,'cibo-chatgpt')
assert.equal(config.headers,undefined)
const consent=oauthConsentRoutes(settings)
let baseTools, baseCall, baseDigest, stableTools
const previous='mail:read mail:draft mail:send repository:read repository:write storage:read'
for(const [extra,selected,mode] of [['',[],'portal'],['mail:read',['mail:read'],'manual'],['mail:read storage:read',['mail:read','storage:read'],'portal'],
  [previous,[],'portal'],[previous,['mail:read'],'portal'],['storage:read storage:write',['storage:read','storage:write'],'portal'],['',[]],[previous,[]],[previous,['mail:read']],[previous,previous.split(' ')],['mail:read',[]],['mail:read',['mail:read']],['repository:read',['repository:read']],
  ['storage:read',['storage:read']],['mail:read storage:read',['mail:read','storage:read']],
  ['storage:read mail:read',['mail:read','storage:read']],['mail:read storage:read',['storage:read']]]){
  const verifier=randomBytes(32).toString('base64url')
  const params={
    client_id:auth.client.clientId, scope:[...auth.defaultScopes,extra].filter(Boolean).join(' '),
    resource:config.url,redirect_uri:mode==='portal'?'https://chatgpt.com/connector/oauth/PlsfTqf2suSu':'https://chatgpt.com/connector_platform_oauth_redirect',
    response_type:'code',state:'test',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),
  }
  const redirect=await request(protocol,'/authorize?'+new URLSearchParams(params))
  assert.equal(redirect.status,303)
  const presented=Object.fromEntries(new URLSearchParams(new URL(redirect.raw).hash.slice(1)))
  assert.equal(presented.scope,params.scope)
  if(!extra || extra===previous){
    const invalid=extra?['mail:send']:['mail:read']
    await assert.rejects(request(consent,'/approve',{...presented,approve:true,serviceScopes:invalid}),/요청된 서비스 권한/)
  }
  const approval=await request(consent,'/approve',{...presented,approve:true,webCatalog:mode==='manual',serviceScopes:selected})
  const callback=new URL(JSON.parse(approval.raw).redirect)
  assert.equal(callback.searchParams.get('iss'),origin)
  const reply=await request(protocol,'/token',{
    client_id:params.client_id,grant_type:'authorization_code',code:callback.searchParams.get('code'),
    code_verifier:verifier,redirect_uri:params.redirect_uri,resource:config.url,
    ...(extra===previous?{scope:params.scope}:{}),
  })
  const {access_token:token,scope}=JSON.parse(reply.raw)
  assert.equal(scope,['documents:read',...selected].join(' '))
  assert.ok(token)
  assert.ok(JSON.parse((await rpc('initialize',token)).raw).result.serverInfo)
  const catalog=JSON.parse((await rpc('tools/list',token)).raw).result.tools
  const names=catalog.map(t=>t.name)
  for(const t of catalog){
    assert.equal(t._meta.securitySchemes[0].type, 'oauth2',t.name)
    assert.ok(t._meta.securitySchemes[0].scopes.includes('documents:read'),t.name)
  }
  const required=name=>catalog.find(t=>t.name===name)._meta.securitySchemes[0].scopes
  assert.deepEqual(required('search_passages'),['documents:read'])
  if(selected.includes('mail:read'))assert.deepEqual(required('search_mail'),['documents:read','mail:read'])
  if(selected.includes('mail:send'))assert.deepEqual(required('send_approved_mail'),['documents:read','mail:read','mail:draft','mail:send'])
  const call=async name=>JSON.parse((await rpc('tools/call',token,{name,arguments:{}})).raw)
  assert.equal(webCatalog,!!mode)
  if(mode){
    assert.deepEqual(required('copy_to_team'),['documents:read','documents:write','storage:read'])
    assert.deepEqual(required('copy_to_personal'),['documents:read','documents:write','storage:read','storage:write'])
    assert.deepEqual(required('save_mail_attachment_to_team'),['documents:read','documents:write','mail:read'])
    for(const name of ['copy_group_to_team','copy_group_to_personal','list_copy_locations','browse_copy_location','save_generated_to_personal'])assert.ok(names.includes(name))
    stableTools??=catalog
    assert.deepEqual(catalog,stableTools)
    assert.ok(!names.some(n=>n.startsWith('request_')))
    assert.ok(names.includes('prepare_mail_draft') && names.includes('send_approved_mail'))
    assert.deepEqual((await call('connection_status')).result.structuredContent.grantedServiceScopes,selected)
    for(const [name,required] of [['list_mail_accounts',['mail:read']],['list_mybox_folders',['storage:read']],['list_gitlab_projects',['repository:read']],['list_google_svn_bindings',['repository:read','storage:read']]]){
      if(required.every(s=>selected.includes(s)))continue
      const challenge=(await call(name)).result
      assert.ok(challenge.isError,name)
      const expected=[...new Set(['documents:read',...selected,...required])]
      assert.ok(challenge._meta['mcp/www_authenticate'][0].endsWith('scope="'+expected.join(' ')+'"'),name)
    }
    assert.equal(new Set(names).size,names.length)
    assert.equal(names.length,64)
    console.log(mode,'scopes',scope,'stable catalog',names.length)
    continue
  }
  if(selected.includes('mail:send')){
    assert.equal(names.length,53)
    assert.ok(names.includes('inspect_mybox_hwpx') && !names.includes('save_mybox_hwpx_as'))
    assert.ok(names.includes('send_approved_mail') && names.includes('list_mybox_folders'))
    assert.ok(!names.includes('prepare_file_download'))
    digest=null
    assert.equal((await rpc('tools/list',token)).status,401)
    console.log('explicit full grant:',scope,'tools:',names.length)
    continue
  }
  if(!selected.length){
    assert.equal(names.length,35)
    assert.equal(new Set(names).size,35)
    assert.equal(names.filter(n=>n.startsWith('request_')).length,9)
    baseTools=names
    baseCall=call
    baseDigest=digest
    const write=JSON.parse((await rpc('tools/call',token,{name:'create_team_text',arguments:{
      parentId:'00000000-0000-4000-8000-000000000001',name:'permission-test.txt',text:'test'
    }})).raw).result
    assert.ok(write.isError)
    assert.match(write._meta['mcp/www_authenticate'][0],/insufficient_scope.*scope="documents:read documents:write"$/)
  }
  const status=(await call('connection_status')).result.structuredContent
  assert.deepEqual(status.grantedServiceScopes,selected)
  assert.equal(status.originalDownloadGranted,false)
  assert.ok(!names.includes('prepare_file_download'))
  assert.ok(names.includes('search_passages'))
  assert.equal(names.includes('read_mail'),selected.includes('mail:read'))
  assert.equal(names.includes('list_gitlab_projects'),selected.includes('repository:read'))
  for(const key of ['send_approved_mail','prepare_mail_draft','prepare_google_svn_commit']){
    assert.ok(!names.includes(key))
    const denied=await call(key)
    assert.ok(JSON.stringify(denied).includes('Tool '+key+' not found'))
  }
  const storage=selected.includes('storage:read')
  assert.equal(names.includes('list_mybox_folders'),storage)
  assert.equal(names.includes('read_mybox_file'),storage)
  assert.equal(names.includes("inspect_mybox_hwpx"),storage); if(storage)assert.equal(names.length,selected.includes('mail:read')?46:41)
  for(const [feature,key] of [['mail','mail:read'],['storage','storage:read']]){
    if(selected.includes(key))continue
    const challenge=(await call('request_'+feature+'_read_access')).result
    assert.ok(challenge.isError)
    assert.match(challenge._meta['mcp/www_authenticate'][0], /error="insufficient_scope", error_description="[^"]+"/)
    const expected=['documents:read',...selected,key]
    assert.ok(challenge._meta['mcp/www_authenticate'][0].endsWith('scope="'+expected.join(' ')+'"'))
    const definition=JSON.parse((await rpc('tools/list',token)).raw).result.tools.find(t=>t.name==='request_'+feature+'_read_access')
    assert.deepEqual(definition._meta.securitySchemes[0].scopes,expected)
  }
  if(extra===previous && !selected.length){
    const renew=scope=>request(protocol,'/token',{client_id:params.client_id,grant_type:'refresh_token',
      refresh_token:JSON.parse(reply.raw).refresh_token,resource:config.url,scope})
    await assert.rejects(renew('documents:read mail:read'),/권한 범위/)
    assert.equal(JSON.parse((await renew(params.scope)).raw).scope,'documents:read')
  }
  digest=null
  assert.equal((await rpc('tools/list',token)).status,401)
  console.log('requested:',params.scope,'granted:',scope,'tools:',names.length,'revoked: 401')
}

// Control: model an existing pre-upgrade token, not a fresh consent.
const existing='cibo_oauth_'+randomBytes(32).toString('base64url')
digest=createHash('sha256').update(config.url+'\n'+existing).digest('hex')
serviceScopes=previous.split(' ')
const oldTools=JSON.parse((await rpc('tools/list',existing)).raw).result.tools.map(t=>t.name)
assert.ok(oldTools.includes('send_approved_mail') && oldTools.includes('read_mail'))
assert.ok(oldTools.includes('request_storage_create_access'))
console.log('Control with previously granted service scopes:',oldTools.length)
assert.ok(!oldTools.includes('prepare_file_download'))
originals=true
const withOriginals=JSON.parse((await rpc('tools/list',existing)).raw).result.tools.map(t=>t.name)
assert.deepEqual(withOriginals.filter(t=>!oldTools.includes(t)),['prepare_file_download'])
const info=JSON.parse((await rpc('tools/call',existing,{name:'connection_status',arguments:{}})).raw).result.structuredContent
assert.equal(info.originalDownloadGranted,true)
assert.deepEqual(info.grantedServiceScopes,serviceScopes)
console.log('Control including original file download:',withOriginals.length)

// Replay each extra tool against the basic grant. Invalid arguments alone
// must not pass this check: the handler must be absent before validation.
assert.equal(withOriginals.length,54)
const extraTools=withOriginals.filter(name=>!baseTools.includes(name))
digest=baseDigest
serviceScopes=[]
originals=false
for(const name of extraTools){
  const denied=await baseCall(name)
  assert.ok(JSON.stringify(denied).includes('Tool '+name+' not found'),name)
}
console.log('Basic grant: rejected before argument validation:',extraTools.length,'write: insufficient_scope')

// A fresh personal-only ChatGPT grant. Exercise actual MCP dispatch, never external services.
const {tokenRoutes}=await import('../apps/api/src/user-mcp.ts')
const links=new Map()
const original=db.query.bind(db)

db.query=async(sql,v)=>{
 if(sql.startsWith('INSERT INTO connection_handoff')){
   assert.equal(v[0],digest);assert.equal(v[1],1)
   links.set(v[2],{provider:v[3],action:v[4]})
   return {rows:[{expires_at:new Date()}],rowCount:1}
 }
 if(sql.startsWith('DELETE FROM connection_handoff h')){
   assert.ok(sql.includes('t.acnt_idntfr=$2')&&sql.includes('h.expires_at>now()'))
   const entry=links.get(v[0])
   if(!entry||v[1]!==1)return {rows:[],rowCount:0}
   links.delete(v[0]);return {rows:[entry],rowCount:1}
 }
 const result=await original(sql,v)
 if(sql.includes('AS web_catalog')&&v[0]===digest)result.rows=[{status:'active',member:1,space:null,company_mail:false,mail_only:false,chat_client:true,web_catalog:true,service_scopes:[]}]
 return result
}
digest=createHash('sha256').update(config.url+'\n'+existing).digest('hex')
const personalCatalog=JSON.parse((await rpc('tools/list',existing)).raw).result.tools
const personalTools=personalCatalog.map(x=>x.name)
for (const [name,args,write] of [
  ['list_personal_app_files',{},false],
  ['create_personal_app_file',{drive:'00000000-0000-4000-8000-000000000001',name:'blocked.txt',text:'test'},true],
]) {
  const expected=['documents:read','storage:read',...(write?['storage:write']:[])]
  assert.deepEqual(personalCatalog.find(t=>t.name===name)._meta.securitySchemes[0].scopes,expected)
  const blocked=JSON.parse((await rpc('tools/call',existing,{name,arguments:args})).raw).result
  assert.equal(blocked.isError,true)
  assert.ok(blocked._meta['mcp/www_authenticate'][0].endsWith('scope="'+expected.join(' ')+'"'))
}
const attachment=personalCatalog.find(t=>t.name==='save_personal_attachment')
assert.deepEqual(attachment._meta.securitySchemes[0].scopes,['documents:read','storage:read','storage:write'])
assert.deepEqual(attachment._meta['openai/fileParams'],['file'])
assert.ok(!personalTools.includes('search_passages')&&!personalTools.includes('copy_to_team'))
const personalCall=async(name,provider)=>JSON.parse((await rpc('tools/call',existing,{name,arguments:{provider}})).raw).result
for(const name of ['start_connection','disconnect_connection','manage_connection']){
 for(const provider of ['bizbee','naver','google','onedrive','mybox','gitlab','svn']){
  const result=await personalCall(name,provider)
  const url=new URL(result.structuredContent.url)
  assert.equal(url.origin,origin)
  assert.equal(url.search,'')
  const key=url.hash.split('=')[1]
  const consume=(account=1)=>request(tokenRoutes(db),'/handoff',{key},undefined,account)
  await assert.rejects(consume(2),/만료/)
  assert.equal(JSON.parse((await consume()).raw).provider,provider)
  await assert.rejects(consume(),/만료/)
 }
}
assert.ok((await personalCall('start_connection','https://example.org')).isError)
for(const provider of ['naver','google']){
 const response=await personalCall('get_connection_status',provider)
 assert.ok(response._meta['mcp/www_authenticate'][0].endsWith('scope="documents:read '+(provider==='naver'?'mail':'storage')+':read"'))
}
console.log('Personal: 21 provider flows, mismatch, replay, invalid service and scope challenges passed')
