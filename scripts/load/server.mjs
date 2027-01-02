// Disposable GitHub runner only. No public listener or production credentials.
import {reviewer} from '../../apps/api/dist/reviewer.js';
import { oauthDiscovery } from '../../apps/api/dist/mcp-oauth.js';
import {embeddingProvider} from '../../apps/api/dist/embeddings.js';
import express from 'express';
import pg from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { driveRouter } from '../../apps/api/dist/drive.js';
import { migrate } from '../../apps/api/dist/database.js';

if (process.env.CIBO_FIXTURE !== 'isolated' || ![process.env.S3_ENDPOINT,process.env.DATABASE_URL].every(x=>new URL(x).hostname==='127.0.0.1')) throw Error('Fixture only');
const schema=process.env.CIBO_SCHEMA ?? 'bench_'+randomUUID().replaceAll('-','');
if(!/^bench_[a-f0-9]{32}$/.test(schema)) throw Error('Invalid schema');
const serve=process.env.CIBO_MODE==='serve';
const db=new pg.Pool({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
if(!serve){await db.query('CREATE SCHEMA '+schema);await migrate(db);}
const app=express(), origin='http://127.0.0.1:3000';
const s3=new S3Client({endpoint:process.env.S3_ENDPOINT,region:'us-east-1',forcePathStyle:true,
  requestChecksumCalculation:'WHEN_REQUIRED',credentials:{accessKeyId:process.env.S3_ACCESS_KEY_ID,secretAccessKey:process.env.S3_SECRET_ACCESS_KEY}});
app.use('/.well-known',oauthDiscovery(origin));
const port=Number(process.env.CIBO_EMBED_PORT);
const mailSource=Number(process.env.CIBO_MAIL_SOURCE);
if(mailSource) await (await import('./mailbox.mjs')).install(mailSource);
const glPort=Number(process.env.CIBO_GITLAB_PORT);
const capture=Number(process.env.CIBO_CAPTURE_PORT);
const gitlab=glPort||mailSource||capture ? {
  serverEnv:{...process.env,CIBO_STORAGE_MASTER_KEY:'63'.repeat(32)},
  mailTransport:async (_,payload)=>{
    if(!capture||payload.mail.from!=='robot@example.invalid') throw Error('Local test sender only');
    const response=await fetch('http://127.0.0.1:'+capture+'/capture',{method:'POST',redirect:'error',
      body:JSON.stringify({...payload.mail,id:payload.messageId})});
    if(response.status!==204)throw Error('Capture failed');
    return {accepted:payload.mail.to,rejected:[]};
  },
  gitlabRead:async (url,token)=>{
    if(url.origin!=='https://gitlab.example.invalid'||token!=='fixture-only') throw Error('Wrong GitLab grant');
    const res=await fetch('http://127.0.0.1:'+glPort+url.pathname+url.search,{redirect:'error'});
    if(!res.ok) throw Error('Unexpected GitLab path');
    return {body:await res.json()};
  }
}:{};
const embeddings=port?embeddingProvider({CIBO_EMBED_URL:'http://127.0.0.1:'+port+'/v1/embeddings',CIBO_EMBED_MODEL:'fixture',CIBO_EMBED_DIMENSIONS:'3'}):undefined;
if(process.env.CIBO_ATLAS_VERIFIER) app.use('/api',reviewer(origin,async()=>{throw Error('No outbound mail in fixtures')}));
app.use('/api',driveRouter({db,...gitlab,embeddings,s3,bucket:process.env.S3_BUCKET,origin,clientId:'test',masterSubject:'admin',
  verify:async subject=>{
    if(serve){
      if(!process.env.CIBO_TEST_ASSERTION || subject!==process.env.CIBO_TEST_ASSERTION) throw Error('invalid assertion');
      subject='member';
    }
    return {subject,email:subject+'@example.com'};
  }}));
const server=app.listen(0,'127.0.0.1',async()=>{
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  if(serve){console.log('READY '+base);return;}
  async function call(path,cookie='',body){
    const r=await fetch(base+path,{headers:{cookie,origin,'Content-Type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    if(!r.ok) throw Error(path+' '+r.status+' '+(await r.text()).slice(0,120));
    return r;
  }
  const login=async credential=>(await call('login','',{credential})).headers.get('set-cookie').split(';')[0];
  const admin=await login('admin'), member=await login('member');
  const {id}=await (await call('me',member)).json();
  await call('admin/team-invites',admin,{recipient:id,space:1});
  const {invites}=await (await call('team-invites',member)).json();
  await call('team-invites/'+invites[0].id,member,{accept:true});
  const roots=(await db.query('SELECT storage_id FROM doc_artcl WHERE doc_space_idntfr=1 AND up_artcl_idntfr IS NULL AND del_grp_idntfr IS NULL')).rows;
  await call('admin/accounts/'+id,admin,{status:'active',role:'editor',access:true,drivePermissions:roots.map(r=>({storageId:r.storage_id,read:true,create:true,update:true,delete:true}))});
  const root=(await (await call('folder',member)).json()).current.id;
  if(process.env.CIBO_MODE==='seed'){
    const {token}=await (await call('mcp-tokens',member,{name:'Isolated comparison'})).json();
    const expired=await login('member');
    const {createHash}=await import('node:crypto');
    await db.query("UPDATE lgn_ssn SET expry_dt=now()-interval '1 second' WHERE ssn_tkn_sha256=$1",
      [createHash('sha256').update(expired.split('=')[1]).digest('hex')]);
    const actor=await (await call('me',member)).json();
    console.log('FIXTURE '+JSON.stringify({root,admin,member,token,expired,actor}));
    server.close();await db.end();s3.destroy();process.exit(0);
  }
  console.log('READY '+JSON.stringify({base,member,root}));
  setInterval(()=>console.log('SAMPLE '+JSON.stringify([process.memoryUsage().rss,process.memoryUsage().arrayBuffers,Number(readFileSync('/sys/fs/cgroup/memory.peak','utf8'))])),50);
});
