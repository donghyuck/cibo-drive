// Run from the repository root with the local development DB, Docker and a built apps/web/out.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm,cp} from 'node:fs/promises';
import {networkInterfaces,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import pg from 'pg';
import {chromium} from 'playwright-core';
import {migrate} from './database.js';
import {driveRouter} from './drive.js';
import {objectStorage} from './object-storage.js';

const cmd=promisify(execFile);
const docker=async(...args:string[])=>(await cmd('docker',args)).stdout.trim();
// Starting the bridge also creates host veth interfaces. The TLS listener
// can be ready before later address notifications reach Chromium. Require a
// quiet network before browser startup, never suppress or retry a failed probe.
async function waitForStableTestNetwork() {
  if (process.platform !== 'linux') return;
  const start = performance.now();
  let changed = start;
  let previous = '';
  while (performance.now() - start < 15_000) {
    const snapshot = JSON.stringify(networkInterfaces());
    if (snapshot !== previous) {
      previous = snapshot;
      changed = performance.now();
    } else if (performance.now() - changed >= 3_000) {
      return;
    }
    await delay(100);
  }
  throw Error('Docker network addresses did not settle before HTTPS test');
}

test('live HTTPS web switch, session, cached tabs and rollback',{timeout:180000},async t=>{
  const image=process.env.CIBO_TEST_WEB_IMAGE!;
  assert.ok(image,'Set CIBO_TEST_WEB_IMAGE to a previous web image');
  const id='webtest'+randomUUID().replaceAll('-','');
  const dir=await mkdtemp(join(tmpdir(),'cibo-switch-'));
  const connectionString=process.env.DATABASE_URL!;
  for(const url of [connectionString,process.env.S3_ENDPOINT!])
    assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname));
  const admin=new pg.Pool({connectionString});
  const db=new pg.Pool({connectionString,options:'-c search_path='+id});
  const storage=objectStorage({...process.env,CIBO_STORAGE_BINDING_MODE:'managed'},db);
  // Linux containers cannot reach the host loopback via host-gateway.
  // Listen only on the disposable bridge and remove it after closing the server.
  await docker('network','create',id);
  const host=process.platform==='linux'
    ? await docker('network','inspect','--format','{{(index .IPAM.Config 0).Gateway}}',id)
    : '127.0.0.1';
  const app=express(), server=app.listen(0,host);
  await once(server,'listening');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let running=true;
  t.after(async()=>{
    running=false;
    await browser?.close();
    await docker('rm','-fv',id,id+'api').catch(()=>{});
    server.closeAllConnections();server.close();
    await docker('network','rm',id).catch(()=>{});
    await storage.closeStorage();await db.end();
    await admin.query('DROP SCHEMA IF EXISTS '+id+' CASCADE');await admin.end();
    await rm(dir,{recursive:true,force:true});
  });
  await admin.query('CREATE SCHEMA '+id);
  await migrate(db);
  const cert=join(dir,'cert.pem'),key=join(dir,'key.pem');
  await cmd('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost','-keyout',key,'-out',cert]);
  await writeFile(join(dir,'tls.caddy'),'tls /test/cert.pem /test/key.pem\n');
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  await docker('run','-d','--name',id+'api','--network',id,'--network-alias','api',
    '--add-host','host.docker.internal:'+(process.platform==='linux'?host:'host-gateway'),image,'caddy','reverse-proxy','--from',':4000',
    '--to','http://host.docker.internal:'+address.port);
  await docker('run','-d','--name',id,'--network',id,'--memory','64m','-e','GOMEMLIMIT=42MiB',
    '-p','127.0.0.1::443','-e','SITE_ADDRESS=localhost','-v',dir+':/test:ro',
    '-v',dir+'/tls.caddy:/etc/caddy/site.d/tls.caddy:ro',image);
  let origin='https://localhost:'+ (await docker('port',id,'443/tcp')).split(':').pop();
  app.use('/api',driveRouter({...storage,db,origin,clientId:'test',masterSubject:'owner',
    verify:async token=>{assert.equal(token,id);return {subject:'owner',email:'owner@example.test'}}}));
  // Docker adds host interfaces while starting the two proxies. Launch Chrome
  // after the bridge and TLS listener are live so startup network changes do
  // not abort baseline requests. The monitored window still includes every switch.
  await cmd("curl",["--cacert",cert,"--retry","5","--retry-all-errors","-fsS",origin+"/api/config"]);
  await waitForStableTestNetwork();
  browser=await chromium.launch({channel:'chrome'});
  const context=await browser.newContext({ignoreHTTPSErrors:true});
  const p=await context.newPage();
  const login=await context.request.post(origin+'/api/login',{headers:{Origin:origin},data:{credential:id}});
  assert.equal(login.status(),204,await login.text());
  const cookies=async()=> (await context.cookies()).map(c=>c.name+'='+c.value).join(';');
  const original=await cookies();assert.ok(original);
  const load=async(page:typeof p)=>{
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.locator('.drive-shell').waitFor({timeout:10000});
    return page.evaluate(()=>Array.from(document.scripts,s=>s.getAttribute('src')||'').filter(x=>x.startsWith('/_next/static/')));
  };
  const old=await load(p);
  const watcher=await context.newPage();
  await watcher.goto(origin+'/terms');
  const site=join(dir,'candidate');
  await cp('apps/web/out',site,{recursive:true});
  const html=await readFile(join(site,'index.html'),'utf8');
  const stale=old.find(path=>!html.includes(path));
  assert.ok(stale,'Use a different previous build');
  const release=async(...args:string[])=>cmd('python3',['deploy/web-release.py','--origin',origin,'--container',id,...args],
    {env:{...process.env,CURL_CA_BUNDLE:cert}});
  const memory=async(label:string)=>{
    const data=await docker('exec',id,'cat','/sys/fs/cgroup/memory.stat','/sys/fs/cgroup/memory.events');
    const metrics=Object.fromEntries(data.split('\n').filter(line=>/^(anon|file|oom|oom_kill|max) /.test(line)).map(line=>line.split(' ')));
    const peak=Number(await docker('exec',id,'cat','/sys/fs/cgroup/memory.peak'));
    t.diagnostic(JSON.stringify({label,...metrics,peak}));
    assert.equal(metrics.oom,'0');
    assert.equal(metrics.oom_kill,'0');
    return Number(metrics.max);
  };
  // Match the file cache already charged to the live 64 MiB container before deployment.
  await docker('exec',id,'dd','if=/dev/zero','of=/tmp/warm-cache','bs=1M','count=24');
  const initialMax=await memory('baseline');
  const failures:string[]=[];
  const started=Date.now();
  let phase='baseline';
  watcher.on('requestfailed',request=>{
    t.diagnostic(JSON.stringify({phase,ms:Date.now()-started,path:new URL(request.url()).pathname,
      networkError:request.failure()?.errorText}));
  });
  let count=0;
  const monitor=(async()=>{
    while(running){
      try{
        await watcher.evaluate(async()=>{
          const [root,me]=await Promise.all(['/', '/api/me'].map(path=>fetch(path,{cache:'no-store',signal:AbortSignal.timeout(3000)})));
          if(!root.ok||!(await root.text()).includes('/_next/static/')||!me.ok||(await me.json()).email!=='owner@example.test')throw Error('availability');
        });
        count++;
      }catch(e){failures.push(String(e))}
      await delay(100);
    }
  })();
  const previous=await docker('inspect','-f','{{.State.StartedAt}}',id);
  const get=async(path:string)=>{const response=await context.request.get(origin+path);assert.equal(response.status(),200,path);return response.text()};
  const challenge='/.well-known/acme-challenge/';
  await docker('exec',id,'mkdir','-p','/srv'+challenge);
  const checkChallenge=async(token:string)=>{
    await docker('exec',id,'touch','/srv'+challenge+token);
    assert.equal(await get(challenge+token),'');
  };
  const baseline=await get('/');
  const chunk=await get(stale);
  // A rejected config must leave both the running and on-disk configuration intact.
  const badScript=join(dir,'web-release.py');
  await cp('deploy/web-release.py',badScript);
  await writeFile(join(dir,'Caddyfile'),'invalid {\n');
  const installed=await docker('exec',id,'cat','/etc/caddy/Caddyfile');
  await assert.rejects(cmd('python3',[badScript,'--origin',origin,'--container',id,'--bootstrap','--site',site]),/wget/);
  assert.equal(await docker('exec',id,'cat','/etc/caddy/Caddyfile'),installed);
  assert.equal(await get('/'),baseline);
  phase='bootstrap';
  await release('--bootstrap','--site',site);
  phase='after-switch';
  await checkChallenge('after-switch');
  await memory('deployed');
  assert.equal(await get('/'),html);
  assert.equal((await context.request.get(origin+'/terms')).headers()['cache-control'],'no-cache');
  assert.equal(await get('/terms'),await readFile(join(site,'terms.html'),'utf8'));
  const tab=await context.newPage();
  const current=await load(tab);
  const fresh=current.find(path=>!old.includes(path));assert.ok(fresh);
  assert.equal(await get(stale),chunk);
  assert.equal(await p.evaluate(async path=>(await fetch(path,{cache:'reload'})).text(),stale),chunk);
  await p.reload({waitUntil:'domcontentloaded'});
  await p.locator('.drive-shell').waitFor({timeout:10000});
  assert.ok(await p.evaluate(path=>Array.from(document.scripts).some(s=>s.getAttribute('src')===path),fresh));
  const freshChunk=await get(fresh);
  assert.equal(await p.evaluate(()=>document.querySelector('.drive-shell')!==null),true);
  await release('--rollback');
  assert.equal(await get('/'),baseline);
  assert.equal(await get(fresh),freshChunk);
  assert.equal(await tab.evaluate(async path=>(await fetch(path,{cache:'reload'})).text(),fresh),freshChunk);
  await tab.reload({waitUntil:'domcontentloaded'});
  await tab.locator('.drive-shell').waitFor({timeout:10000});
  phase='rollback';
  await release('--site',site,'--check','/usr/bin/false').then(()=>assert.fail('expected rollback'),e=>assert.match(e.stdout,/Restored/));
  assert.equal(await get('/'),baseline);
  await checkChallenge('after-restore');
  await memory('restored');
  await release('--rollback');
  assert.equal(await get('/'),html);
  await release('--rollback');
  assert.equal(await get('/'),baseline);
  phase='regular';
  await release('--site',site);
  assert.equal(await get('/'),html);
  await memory('regular');
  await release('--rollback');
  assert.equal(await get('/'),baseline);
  await rm(join(site,fresh));
  await assert.rejects(release('--site',site),/No such file/);
  assert.equal(await get('/'),baseline);
  assert.equal(await cookies(),original);
  assert.equal(await docker('inspect','-f','{{.State.StartedAt}}',id),previous);
  const finalMax=await memory('final');
  // Emulated Caddy includes translation memory. Enforce the cache budget on native runs.
  const arch=await docker('image','inspect','-f','{{.Architecture}}',image);
  if(arch===(process.arch==='x64'?'amd64':process.arch))assert.equal(finalMax,initialMax);
  running=false;await monitor;
  t.diagnostic(JSON.stringify({requests:count*2,failures:failures.length,peak:await docker('exec',id,'cat','/sys/fs/cgroup/memory.peak')}));
  assert.ok(count>10);assert.deepEqual(failures,[]);
  // Persistence is a separate check, outside the zero-downtime interval.
  await release('--rollback');
  await docker('restart',id);
  origin='https://localhost:'+ (await docker('port',id,'443/tcp')).split(':').pop();
  await cmd('curl',['--cacert',cert,'--retry','5','--retry-all-errors','-fsS',origin+'/api/config']);
  assert.equal(await get('/'),html);
  assert.equal(await get(stale),chunk);
});
