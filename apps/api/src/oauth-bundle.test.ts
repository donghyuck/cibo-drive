import {test} from 'node:test';
import assert from 'node:assert/strict';
import {oauthProtocolRoutes, oauthConsentRoutes} from './mcp-oauth.js';
import type {Settings} from './drive.js';
import type {Router,Request,Response} from 'express';
const origin='https://example.invalid';
const settings={origin} as Settings;
const base={client_id:'cibo-chatgpt',response_type:'code',state:'test',
  redirect_uri:'https://chatgpt.com/connector/oauth/PlsfTqf2suSu',
  code_challenge:'a'.repeat(43),code_challenge_method:'S256'};
const bundle='documents:read mail:read mail:draft mail:send repository:read repository:write storage:read';
function route(router:Router,query:object,body?:object){
  return new Promise<string>((resolve,reject)=>{
    const req={method:body?'POST':'GET',url:body?'/approve':'/authorize',headers:{},query,body} as Request;
    const res={locals:{user:{status:'active',space_id:1}},once(){},set(){},
      redirect:(status:number,url:string)=>status===303?resolve(url):reject(Error('unexpected status')),
      json:()=>reject(Error('unexpected approval'))} as unknown as Response;
    router(req,res,err=>reject(err??Error('missing route')));
  });
}
// Discovery preserves the requested scope. The separate approval step narrows it.
for(const scope of [
  bundle,bundle.split(' ').reverse().join(' '),bundle+' mail:read',
  ...['',' mail:read',' mail:read mail:draft mail:send',' repository:read storage:read repository:write',
      ' repository:read storage:read mail:read',' documents:write storage:read storage:write']
      .map(extra=>'documents:read'+extra)
]){
  test('consent scope '+scope,async()=>{
    const url=new URL(await route(oauthProtocolRoutes(settings),{...base,scope}));
    const result=new URLSearchParams(url.hash.slice(1));
    assert.equal(result.get('scope'),scope);
    assert.equal(result.get('state'),base.state);
    assert.equal(result.get('code_challenge'),base.code_challenge);
  });
}
for(const [scope,serviceScopes] of [
  ['documents:read',['mail:read']],
  [bundle,['storage:read','storage:write']],
  [bundle,['mail:send']],
  [bundle,['repository:read','repository:write']],
  ['documents:read storage:read storage:write',['storage:write']],
] as const){
  test('reject unrequested or incomplete selection '+serviceScopes.join(' '),async()=>{
    await assert.rejects(route(oauthConsentRoutes(settings),{},{...base,scope,approve:true,serviceScopes}),{status:400});
  });
}
test('reject invalid scopes before narrowing',async()=>{
  await assert.rejects(route(oauthProtocolRoutes(settings),{...base,scope:bundle+' unknown'}),{status:400});
});
