import {GetObjectCommand} from '@aws-sdk/client-s3';
import {svnFolderPull} from './svn-folder-pull.js';
import {objectStorage} from './object-storage.js';
import type {SourceItem} from './svn-pull-source.js';
import {addFolderSvnSummaries} from './folder-svn-summary.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import express from 'express';
import pg from 'pg';
import {migrate} from './database.js';
import {personalSvn} from './personal-svn.js';
import {HttpError} from './drive-db.js';
import {sealSecret} from '../../../scripts/recovery/storage.mjs';

test('folder sync policy is scoped to the team folder and the owner of the registered SVN connection',async t=>{
  const url=process.env.DATABASE_URL!;
  assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname));
  const schema='svn_policy_'+randomUUID().replaceAll('-','');
  const admin=new pg.Pool({connectionString:url});
  await admin.query('CREATE SCHEMA '+schema);
  const db=new pg.Pool({connectionString:url,options:'-c search_path='+schema});
  t.after(async()=>{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()});
  await migrate(db);
  const root=(await db.query('SELECT artcl_idntfr AS id FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1')).rows[0].id;
  const folder=(await db.query("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm) VALUES(1,$1,'test') RETURNING artcl_idntfr AS id",[root])).rows[0].id;
  const account=(await db.query("INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('test','svn','svn@example.test','active','editor') RETURNING acnt_idntfr AS id")).rows[0].id;
  await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn) VALUES($1,1,'editor',true)",[account]);
  const id=randomUUID(),address='https://example.test/svn',username='reader',env={CIBO_STORAGE_MASTER_KEY:'ab'.repeat(32)};
  const secret=sealSecret(env,JSON.stringify(['personal-svn',account,id,address,username]),'fixture-password');
  await db.query('INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)',[id,account,address,username,secret]);
  const actor={id:account,space_id:1,role:'editor',status:'active'};
  const app=express();app.use(express.json());app.use((_req,res,next)=>{res.locals.user=actor;next()});
  const session='d'.repeat(64);
  await db.query("INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr) VALUES($1,$2,now()+interval '5 minutes',1)",[session,account]);
  const storage=objectStorage(process.env,db);
  t.after(()=>storage.closeStorage());
  let content=Buffer.from('sample content'),remote:SourceItem[]=[];
  app.use('/sync',svnFolderPull({db,serverEnv:env,...storage},()=>session,()=>({list:async()=>[...remote],read:async()=>content})));
  app.use(personalSvn({db,serverEnv:env},async (base,path,user,password)=>{
    assert.equal(base,address);assert.equal(user,username);assert.equal(password,'fixture-password');
    if(path==='missing')throw new HttpError(422,'missing');
    return ['docs'];
  }));
  app.use((error:Error,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(error instanceof HttpError?error.status:500).json({error:error.message}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const target=origin+'/folders/'+folder+'/settings';
  const policy={connectionId:id,path:'docs',create:true,update:false,delete:false};
  const put=(body:typeof policy)=>fetch(target,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await put(policy)).status,200);
  assert.deepEqual((await (await fetch(target)).json()).settings,{...policy,address});
  assert.equal((await put({...policy,path:'missing'})).status,409);
  assert.equal((await (await fetch(target)).json()).settings.path,'docs');
  actor.role='viewer';assert.equal((await put({...policy,delete:true})).status,403);
  actor.role='editor';actor.space_id=2;assert.equal((await fetch(target)).status,404);
  actor.space_id=1;assert.equal((await put({...policy,create:false,update:true})).status,200);
  assert.equal((await (await fetch(target)).json()).settings.delete,false);
  const importTo=(parent:string,body:typeof policy)=>fetch(origin+'/folders/'+parent+'/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await importTo(folder,policy)).status,409);
  const imported=await importTo(root,{...policy,path:'trunk/docs'});
  assert.equal(imported.status,201);
  const child=(await imported.json()).folderId;
  async function readSummaries(space:number,viewer:string) {
    const rows:{id:string;svn?:unknown}[]=[{id:child},{id:root}];
    await addFolderSvnSummaries(db,space,viewer,rows);
    return rows;
  }
  const summary={repository:'svn',path:'trunk/docs',create:true,update:false,delete:false};
  assert.deepEqual(await readSummaries(1,account),[{id:child,svn:{...summary,address}},{id:root}]);
  assert.deepEqual(await readSummaries(1,randomUUID()),[{id:child,svn:summary},{id:root}]);
  assert.deepEqual(await readSummaries(2,account),[{id:child},{id:root}]);
  const stored=(await db.query('SELECT a.artcl_nm,a.up_artcl_idntfr,a.storage_id,p.directory,p.allow_create,p.allow_update,p.allow_delete FROM doc_artcl a JOIN svn_folder_policy p ON a.artcl_idntfr=p.folder_id WHERE a.artcl_idntfr=$1',[child])).rows[0];
  assert.equal(stored.artcl_nm,'docs');assert.equal(stored.up_artcl_idntfr,root);assert.equal(stored.directory,'trunk/docs');
  assert.deepEqual([stored.allow_create,stored.allow_update,stored.allow_delete],[true,false,false]);
  assert.equal((await importTo(root,policy)).status,409);
  assert.equal((await importTo(root,{...policy,path:'missing'})).status,422);
  assert.equal((await db.query("SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm='missing'",[root])).rowCount,0);
  const preview=async(includeHidden?:boolean,includeSubfolders?:boolean)=>{const r=await fetch(origin+'/sync/'+child+'/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({includeHidden,includeSubfolders})});assert.equal(r.status,200);return r.json()};
  const apply=(token:string,includeHidden?:boolean,includeSubfolders?:boolean)=>fetch(origin+'/sync/'+child+'/apply',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,includeHidden,includeSubfolders})});
  remote=[{path:'sub',folder:true,etag:'',size:0},{path:'sub/test.md',folder:false,etag:'1',size:content.length}];
  let plan=await preview();assert.equal(plan.batch.length,2);
  assert.equal((await apply(plan.token)).status,200);
  assert.equal((await preview()).changes.length,0);
  const {id:file,revision:initialRevision}=(await db.query("SELECT artcl_idntfr AS id,cn_ver_no AS revision FROM doc_artcl WHERE artcl_nm='test.md'")).rows[0];
  content=Buffer.from('new sample content');remote[1]={...remote[1],etag:'2',size:content.length};
  assert.equal((await preview()).batch.length,0); // update is not granted
  await db.query("UPDATE svn_folder_policy SET allow_update=true WHERE folder_id=$1",[child]);
  plan=await preview();assert.equal(plan.batch.length,1);
  await db.query("UPDATE svn_folder_policy SET allow_update=false WHERE folder_id=$1",[child]);
  assert.equal((await apply(plan.token)).status,409);
  await db.query("UPDATE svn_folder_policy SET allow_update=true WHERE folder_id=$1",[child]);
  assert.equal((await apply((await preview()).token)).status,200);
  assert.equal((await db.query('SELECT cn_ver_no FROM doc_artcl WHERE artcl_idntfr=$1',[file])).rows[0].cn_ver_no,initialRevision+1);
  assert.equal((await db.query('SELECT 1 FROM doc_artcl_ver WHERE artcl_idntfr=$1 AND cn_ver_no=$2',[file,initialRevision])).rowCount,1);
  remote=remote.slice(0,1);assert.equal((await preview()).batch.length,0); // delete is not granted
  await db.query('UPDATE svn_folder_policy SET allow_delete=true WHERE folder_id=$1',[child]);
  plan=await preview();await db.query("UPDATE doc_artcl SET file_sha256=repeat('1',64) WHERE artcl_idntfr=$1",[file]);
  assert.equal((await apply(plan.token)).status,409);assert.equal((await preview()).batch.length,0);
  await db.query("UPDATE doc_artcl SET file_sha256=(SELECT elem->>'hash' FROM svn_folder_policy p,jsonb_array_elements(p.sync_baseline) elem WHERE p.folder_id=$1 AND elem->>'path'='sub/test.md') WHERE artcl_idntfr=$2",[child,file]);
  assert.equal((await apply((await preview()).token)).status,200);
  assert.ok((await db.query('SELECT del_grp_idntfr FROM doc_artcl WHERE artcl_idntfr=$1',[file])).rows[0].del_grp_idntfr);
  // Distinct SVN paths may have identical arbitrary binary contents.
  content=Buffer.from([0xff,0x00,0xc0,0x12]);
  remote.push(...['sub/drawing.hwp','sub/Makefile'].map(path=>({path,folder:false,etag:'binary',size:content.length})));
  plan=await preview();assert.equal(plan.batch.length,2);assert.equal(plan.items.length,3);
  assert.equal((await apply(plan.token)).status,200);
  const binaries=await db.query("SELECT a.artcl_nm,a.file_sha256,a.s3_objt_key,t.artcl_idntfr AS extraction FROM doc_artcl a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE a.artcl_nm=ANY($1::text[])",[['drawing.hwp','Makefile']]);
  assert.equal(binaries.rowCount,2);
  for(const f of binaries.rows){
    assert.equal(f.extraction,null);
    const obj=await storage.s3.send(new GetObjectCommand({Bucket:storage.bucket,Key:f.s3_objt_key}));
    assert.deepEqual(Buffer.from(await obj.Body!.transformToByteArray()),content);
  }
  plan=await preview();assert.equal(plan.changes.length,0);assert.equal(plan.items.length,3);
  const visibleRemote=[...remote];
  remote.push({path:'sub/.cache',folder:true,etag:'',size:0},{path:'sub/.cache/blob',folder:false,etag:'h',size:content.length},
    {path:'.env',folder:false,etag:'e',size:content.length},{path:'guard',folder:true,etag:'',size:0},
    {path:'guard/.keep',folder:false,etag:'k',size:content.length});
  plan=await preview();assert.deepEqual(plan.batch,['guard']);assert.equal(plan.items.length,4);
  assert.equal((await apply(plan.token,true)).status,409);
  plan=await preview(true);assert.equal(plan.batch.length,5);assert.equal((await apply(plan.token,true)).status,200);
  const rootFiles=await preview(true,false);
  assert.deepEqual(rootFiles.items.map((i:{path:string})=>i.path),['.env']);
  assert.equal(rootFiles.changes.length,0);
  assert.equal((await apply(rootFiles.token,true,true)).status,409);
  const shallow=await preview(false,false);
  assert.equal(shallow.items.length,0);
  assert.equal(shallow.changes.length,0); // Existing managed subtrees must never become deletions.
  assert.equal((await apply(shallow.token,false,false)).status,200);
  assert.equal((await preview(true,true)).changes.length,0);
  remote=visibleRemote;
  plan=await preview();assert.equal(plan.items.length,3);assert.equal(plan.batch.length,0);
  assert.deepEqual(plan.changes.map((c:{path:string})=>c.path),['guard']); // Hidden children protect their visible parent from recursive trash.
  plan=await preview(true);assert.ok(plan.batch.includes('.env')&&plan.batch.includes('sub/.cache/blob'));
  const many=Array.from({length:112},(_,i)=>({path:'batch-'+String(i).padStart(3,'0'),folder:true,etag:'',size:0}));
  remote=[...visibleRemote,...many];
  const advance=(cursor:{token:string;after?:string})=>fetch(origin+'/sync/'+child+'/apply',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(cursor)});
  const first=await (await advance({token:(await preview()).token})).json();
  assert.equal(first.applied,50);
  assert.equal((await advance({...first.next,after:'another'})).status,409);
  remote.push({path:'unreviewed',folder:true,etag:'',size:0});
  assert.equal((await advance(first.next)).status,409);
  remote.pop();
  const second=await (await advance(first.next)).json();
  assert.equal(second.applied,50);
  assert.equal((await advance(first.next)).status,409);
  const last=await (await advance(second.next)).json();
  assert.deepEqual(last,{applied:12,next:null});
  assert.equal((await preview()).batch.length,0);
  actor.id=randomUUID();assert.equal((await put(policy)).status,404);
  actor.id=account;await db.query('DELETE FROM personal_svn_connection WHERE id=$1',[id]);
  assert.equal((await (await fetch(target)).json()).settings,null);
});
