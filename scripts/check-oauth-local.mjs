import {IncomingMessage,ServerResponse} from 'node:http'
import {Socket} from 'node:net'
import {randomBytes,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {oauthProtocolRoutes,oauthConsentRoutes,oauthDiscovery} from '../apps/api/src/mcp-oauth.ts'
import {mcpEndpoint} from '../apps/api/src/user-mcp.ts'
const config=JSON.parse(execFileSync('unzip',['-p',process.argv[2],'mcp.json'])).mcpServers['cibo-drive']
const origin=new URL(config.url).origin,auth=config.extensions['com.openai'].auth
// In-memory test double for SQL and signed-in user. No production credentials or network.
let grant, digest, serviceScopes, originals
const db={connect:async()=>db,release(){},async query(sql,v){
 let rows=[]
 if(sql.includes('AS role_cd'))rows=[{role_cd:'viewer'}]
 if(sql.includes('AS total'))rows=[{total:0}]
 if(sql.startsWith('INSERT INTO mcp_acs_tkn'))grant=v
 if(sql.startsWith('UPDATE mcp_acs_tkn')&&grant){
  assert.deepEqual([v[0],v[1],v[5],v[4],v[6]],grant.slice(2,7))
  originals=grant[11];
  serviceScopes=grant[13];assert.ok(Array.isArray(serviceScopes))
  digest=v[2];grant=null;rows=[{tkn_idntfr:1,service_scopes:serviceScopes}]
 }else if(digest&&v?.[0]===digest)rows=[{status:'active',member:1,space:1,chat_client:true,originals,service_scopes:serviceScopes}]
 if(sql.includes('AS files,'))rows=[{files:0,ready:0,failed:0,pending:0}]
 return {rows,rowCount:rows.length}
}}
const settings={origin,db,serverEnv:{CIBO_STORAGE_MASTER_KEY:randomBytes(32).toString('hex')},embeddings:{model:"test"}},protocol=oauthProtocolRoutes(settings),mcp=mcpEndpoint(settings,{})
function request(router,url,body,token){
 return new Promise((resolve,reject)=>{
 const sock=new Socket(),req=new IncomingMessage(sock)
 req.query=Object.fromEntries(new URL(url,origin).searchParams);req.url=url;req.method=body?'POST':'GET';req.body=body
 req.headers={host:new URL(origin).host,accept:'application/json, text/event-stream','content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})}
 req.rawHeaders=Object.entries(req.headers).flat();req.httpVersion='1.1';req.push(null)
 const res=new ServerResponse(req);res.locals={user:{status:'active',id:1,space_id:1,role:'viewer'}}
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
assert.equal(auth.authorizationUrl,origin+'/api/oauth/authorize')
assert.equal(auth.tokenUrl,origin+'/api/oauth/token')
assert.deepEqual(auth.baseScopes,['documents:read'])
const consent=oauthConsentRoutes(settings)
const previous='mail:read mail:draft mail:send repository:read repository:write storage:read'
for(const [extra,selected] of [['',[]],[previous,[]],['mail:read',[]],['mail:read',['mail:read']],['repository:read',['repository:read']]]){
  const verifier=randomBytes(32).toString('base64url')
  const params={
    client_id:auth.client.clientId, scope:['documents:read',extra].filter(Boolean).join(' '),
    resource:config.url,redirect_uri:'https://chatgpt.com/connector/oauth/PlsfTqf2suSu',
    response_type:'code',state:'test',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),
  }
  const redirect=await request(protocol,'/authorize?'+new URLSearchParams(params))
  assert.equal(redirect.status,303)
  const presented=Object.fromEntries(new URLSearchParams(new URL(redirect.raw).hash.slice(1)))
  assert.equal(presented.scope,extra===previous?'documents:read':params.scope)
  const approval=await request(consent,'/approve',{...presented,approve:true,serviceScopes:selected})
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
  const names=JSON.parse((await rpc('tools/list',token)).raw).result.tools.map(t=>t.name)
  const call=async name=>JSON.parse((await rpc('tools/call',token,{name,arguments:{}})).raw)
  const status=(await call('connection_status')).result.structuredContent
  assert.deepEqual(status.grantedServiceScopes,selected)
  assert.equal(status.originalDownloadGranted,false)
  assert.ok(!names.includes('prepare_file_download'))
  assert.ok(names.includes('search_passages'))
  assert.equal(names.includes('read_mail'),selected.includes('mail:read'))
  assert.equal(names.includes('list_gitlab_projects'),selected.includes('repository:read'))
  for(const key of ['send_approved_mail','prepare_mail_draft','read_mybox_file','prepare_google_svn_commit']){
    assert.ok(!names.includes(key))
    const denied=await call(key)
    assert.ok(denied.error || denied.result?.isError)
  }
  if(!selected.includes('mail:read')){
    const challenge=(await call('request_mail_read_access')).result
    assert.ok(challenge.isError)
    assert.match(challenge._meta['mcp/www_authenticate'][0],/scope="documents:read mail:read"$/)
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
