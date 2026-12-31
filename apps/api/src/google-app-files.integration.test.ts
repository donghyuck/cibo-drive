/// <reference lib="es2024.promise" />
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import pg from 'pg';
import {sealSecret} from '../../../scripts/recovery/storage.mjs';
import {migrate} from './database.js';
import type {Settings} from './drive.js';
import {appScope} from './google-drive.js';
import {appFiles,personalDriveRoutes} from './personal-drives.js';

test('two API instances cannot create the same Google TXT concurrently', {timeout:30000}, async t=>{
  const connectionString=process.env.DATABASE_URL!;
  assert.ok(['localhost','127.0.0.1'].includes(new URL(connectionString).hostname));
  const schema='app_files_'+randomUUID().replaceAll('-','');
  const admin=new pg.Pool({connectionString});
  const makePool=()=>new pg.Pool({connectionString,options:'-c search_path='+schema,max:2});
  const db=makePool(), other=makePool();
  const started=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>();
  t.after(async()=>{
    resume.resolve();
    await Promise.all([db.end(),other.end()]);
    await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA '+schema);
  await migrate(db);
  const owner=randomUUID(), drive=randomUUID(), root='fixture_root';
  const hash=createHash('sha256').update(randomUUID()).digest('hex');
  const serverEnv={CIBO_STORAGE_MASTER_KEY:'b'.repeat(64),CIBO_GOOGLE_DRIVE_CLIENT_ID:'fixture',CIBO_GOOGLE_DRIVE_CLIENT_SECRET:'fake'};
  const token=sealSecret(serverEnv,JSON.stringify(['personal-drive','google',owner,drive]),
    JSON.stringify({scope:appScope,appRoot:root,access:'fixture',refresh:'fixture',expiresAt:Date.now()+3600000}));
  await db.query(`INSERT INTO user_acnt(acnt_idntfr,oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd)
    VALUES($1,'https://accounts.google.com','fixture','fixture@example.invalid','active','viewer')`,[owner]);
  await db.query(`INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name)
    VALUES($1,$2,'google',$3,$4,'Fixture')`,[drive,owner,token,root]);
  await db.query(`INSERT INTO mcp_acs_tkn(acnt_idntfr,tkn_nm,tkn_sha256,oauth_clnt_id,service_scopes)
    VALUES($1,'fixture',$2,'cibo-chatgpt',ARRAY['storage:read','storage:write'])`,[owner,hash]);

  const text='한 번만 저장', name='검증.txt';
  let writes=0, searches=0;
  const fakeDrive:typeof fetch=async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==='/drive/v3/files/'+root)
      return Response.json({trashed:false,mimeType:'application/vnd.google-apps.folder',appProperties:{cibo:drive}});
    if(path==='/drive/v3/files'){
      if(++searches===1){started.resolve();await resume.promise;}
      return Response.json({files:writes?[{id:'saved'}]:[]});
    }
    assert.equal(path,'/upload/drive/v3/files');
    assert.equal(init?.method,'POST');
    writes++;
    return Response.json({id:'saved',name,size:String(Buffer.byteLength(text)),sha256Checksum:createHash('sha256').update(text).digest('hex')});
  };
  function worker(pool:pg.Pool){
    const settings={db:pool,origin:'https://example.invalid',serverEnv,personalDriveFetch:fakeDrive} as unknown as Settings;
    personalDriveRoutes(settings,()=>owner);
    return (filename:string)=>appFiles.get(settings)!(owner,hash,{drive,name:filename,text});
  }
  const first=worker(db), second=worker(other);
  const pending=first(name);
  try{
    await Promise.race([started.promise,pending.then(()=>assert.fail('preflight missing'))]);
    await assert.rejects(second(name.normalize('NFD')),{status:409,message:/저장 중/});
    assert.equal(searches,1);
    assert.equal(writes,0);
  }finally{resume.resolve();}
  assert.equal((await pending).verified,true);
  await assert.rejects(second(name),{status:409,message:/같은 이름의 파일이 있습니다/});
  assert.equal(searches,2);
  assert.equal(writes,1);
});
