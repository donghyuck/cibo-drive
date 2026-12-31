// Isolated smoke tests for the exported site. No production account or external requests.
import {chromium,webkit} from 'playwright-core';
import express from 'express';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const server=express().use(express.static('apps/web/out')).listen(0,'127.0.0.1');
await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=process.env.BROWSER==='webkit'?await webkit.launch({executablePath:process.env.WEBKIT_BIN}):await chromium.launch({channel:'chrome'});
try {
 for (const [width,theme,locale] of [[320,'day','ko-KR'],[390,'night','ko-KR'],[1280,'day','en-US'],[1366,'night','ko-KR']]){
  const page=await browser.newPage({locale,viewport:{width,height:740}});
  page.setDefaultTimeout(3500);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  await page.addInitScript(t=>localStorage.setItem('cibo.appearance',t),theme);
  let drives=[];
  const fixtures={me:{email:'demo@example.invalid',role:'viewer',status:'active',id:'test',space_id:null,onboarding_pending:true},
    'mcp-tokens':[],config:{},'team-invites':{invites:[]},'personal-mail':{connections:[{mcpEnabled:false}]},
    gitlab:{accounts:[{}],projects:[{reviewEnabled:true}]},'onboarding/seen':{}};
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith('/api/'))return route.continue();
    const k=u.pathname.slice(5);
    return route.fulfill({json:k==='personal-drives'?{connections:drives}:fixtures[k]??[]});
  });
  await page.goto(origin);
  const start=page.locator('.start-panel');
  const expect=async re=>start.getByText(re).first().waitFor();
  await expect(/Google Drive, OneDrive/);
  for(const [id,re] of [[1,/메일 열람|Enable reading/],[2,/조회를 허용한|Project access is enabled/],[3,/가입 이메일|Ask your administrator to invite/],[0,/Google Drive, OneDrive/]]){
    await start.locator('.start-tabs button').nth(id).click();
    await expect(re);
    assert(await start.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Panel overflow at '+width);
  }
  drives=[{provider:'google',id:'fixture',roots:[],auth:{state:'ok'}}];
  await page.reload();await expect(/계정을 연결했어요|Account connected/);
  drives[0].auth.state='reauth_required';await page.reload();await expect(/인증 갱신 필요|Renewal required/);
  await page.goto(origin+'/guide.html');
  const zip=page.locator('#install a[download][href$=".zip"]');
  assert.equal(await zip.count(),1);assert.equal(await zip.isVisible(),false);
  await page.locator('#install details.web-mcp-help > summary').first().click();
  await page.locator('#install .mcp-guide-field').first().waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  assert.deepEqual(errors,[]);
  console.log('PASS',width,theme,locale);
  await page.close();
 }
}finally{await browser.close();server.close()}
