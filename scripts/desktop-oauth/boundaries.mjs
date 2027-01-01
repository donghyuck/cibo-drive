import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const endpoint=readFileSync('local-origin','utf8').trim()+'/api/mcp'
const marker={'X-Cibo-Connect':'0.2.7'}
async function request(headers,method='tools/list',params={}) {
 return fetch(endpoint,{method:'POST',headers:{accept:'application/json, text/event-stream',
  'content-type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
}
for(const headers of [{},{...marker,authorization:'Bearer invalid'},{...marker,origin:'https://example.invalid'}]){
 const res=await request(headers)
 assert.equal(res.status,401)
 assert.ok(res.headers.get('www-authenticate').includes('resource_metadata='))
}
const list=await (await request(marker)).json()
assert.deepEqual(list.result.tools.map(t=>t.name),['connection_status'])
assert.deepEqual(list.result.tools[0]._meta.securitySchemes,[{type:'oauth2',scopes:['documents:read']}])
const denied=await (await request(marker,'tools/call',{name:'search_passages',arguments:{question:'Atlas'}})).json()
assert.ok(denied.error || denied.result?.isError)
assert.ok(!JSON.stringify(denied).includes('15 March'))
console.log('Unauthenticated isolation checks passed')
