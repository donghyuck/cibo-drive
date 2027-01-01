// Disposable GitHub runner only. No public listener or production credentials.
import express from 'express';
import pg from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { driveRouter } from '../../apps/api/dist/drive.js';
import { migrate } from '../../apps/api/dist/database.js';

if (process.env.CIBO_FIXTURE !== 'isolated' || ![process.env.S3_ENDPOINT,process.env.DATABASE_URL].every(x=>new URL(x).hostname==='127.0.0.1')) throw Error('Fixture only');
const schema='bench_'+randomUUID().replaceAll('-','');
const db=new pg.Pool({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
await db.query('CREATE SCHEMA '+schema);
await migrate(db);
const app=express(), origin='http://127.0.0.1:3000';
const s3=new S3Client({endpoint:process.env.S3_ENDPOINT,region:'us-east-1',forcePathStyle:true,
  requestChecksumCalculation:'WHEN_REQUIRED',credentials:{accessKeyId:process.env.S3_ACCESS_KEY_ID,secretAccessKey:process.env.S3_SECRET_ACCESS_KEY}});
app.use('/api',driveRouter({db,s3,bucket:process.env.S3_BUCKET,origin,clientId:'test',masterSubject:'admin',
  verify:async subject=>({subject,email:subject+'@example.com'})}));
const server=app.listen(0,'127.0.0.1',async()=>{
  const base='http://127.0.0.1:'+server.address().port+'/api/';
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
  console.log('READY '+JSON.stringify({base,member,root}));
  setInterval(()=>console.log('SAMPLE '+JSON.stringify([process.memoryUsage().rss,process.memoryUsage().arrayBuffers,Number(readFileSync('/sys/fs/cgroup/memory.peak','utf8'))])),50);
});
