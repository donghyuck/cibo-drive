import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const origin=readFileSync('local-origin','utf8'),login=origin+'/api/oauth/reviewer'
const url=new URL(readFileSync(0,'utf8')), q=url.searchParams
assert.equal(url.origin+url.pathname,origin+'/api/oauth/authorize')
assert.equal(q.get('client_id'),'cibo-codex')
assert.equal(q.get('code_challenge_method'),'S256')
assert.equal(q.get('scope')??'documents:read','documents:read')
const uri=q.get('redirect_uri')
assert.match(uri,/^http:\/\/127\.0\.0\.1:\d+\/callback(\/[\w-]{12})?$/)
const post=(url,data,cookie='')=>fetch(url,{method:'POST',redirect:'manual',body:new URLSearchParams(data),headers:{origin,cookie}})
const session=await post(login+'/sign-in',{username:'atlas-review',password:process.env.ATLAS_LOCAL})
console.log('demo sign-in',session.status)
const cookie=session.headers.get('set-cookie')?.split(';')[0]
assert.ok(cookie?.startsWith('__Host-cibo-review='))
const page=await fetch(url,{redirect:'manual',headers:{cookie}})
const text=await page.text()
const ticket=text.match(/name=ticket value="([^"]+)"/)?.[1]
console.log("page",page.status,text.includes("Atlas"),text.includes("documents:read"),!!ticket,text.includes("mail:read"),q.get("scope"),q.get("resource"),new URL(uri).pathname,q.get("state").length, text.match(/<title>([^<]{1,60})/)?.[1])
assert.ok(ticket && text.includes('Atlas') && text.includes('documents:read') && !text.includes('mail:read'))
const approved=await post(login+'/consent',{ticket},cookie)
assert.equal(approved.status,303)
const cb=new URL(approved.headers.get('location'))
assert.ok(cb.origin+cb.pathname===uri && cb.searchParams.get('state')===q.get('state') && cb.searchParams.get('code')?.startsWith('demo_'))
const result=await fetch(cb,{redirect:'manual'})
console.log('loopback',result.status)
