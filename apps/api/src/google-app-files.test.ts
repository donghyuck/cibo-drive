/// <reference lib="es2024.promise" />
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {sealSecret} from '../../../scripts/recovery/storage.mjs';
import {appFiles,personalDriveRoutes} from './personal-drives.js';
import {googleDrive,appScope} from './google-drive.js';
import type {Settings} from './drive.js';

function textFolder(){
 const env={CIBO_STORAGE_MASTER_KEY:randomBytes(32).toString('hex'),CIBO_GOOGLE_DRIVE_CLIENT_ID:'client',CIBO_GOOGLE_DRIVE_CLIENT_SECRET:'fake'};
 const id=randomUUID(),owner=randomUUID(),root='root123',text='전용 저장 시험';
 const hash=createHash('sha256').update(text).digest('hex');
 const sealed_token=sealSecret(env,JSON.stringify(['personal-drive','google',owner,id]),JSON.stringify({scope:appScope,appRoot:root,access:'test',refresh:'test',expiresAt:Date.now()+3600000}));
 const entry={id,account_id:owner,provider:'google',root_id:root,root_name:'Test',credential_revision:1,sealed_token};
 const service_scopes=['storage:read','storage:write'];
 const input={drive:id,name:'sample.txt',text};
 const locks=new Set<string>();
 const fixture={
   input,service_scopes,writes:0,queries:[] as string[],
   list:async()=>Response.json({files:fixture.writes?[{id:'file'}]:[]}),
   upload:()=>Response.json({id:'file',name:input.name.normalize('NFC'),size:String(Buffer.byteLength(text)),sha256Checksum:hash}),
 };
 const db={
   query:async(sql:string)=>({rows:sql.includes('mcp_acs_tkn')?[{service_scopes}]:[entry]}),
   async connect(){
     let key:string|undefined;
     return {
       async query(sql:string,args:string[]){
         if(sql.includes('pg_try_advisory_xact_lock')){
           if(locks.has(args[0]))return {rows:[{acquired:false}]};
           key=args[0];locks.add(key);
           return {rows:[{acquired:true}]};
         }
         if((sql==='COMMIT'||sql==='ROLLBACK')&&key)locks.delete(key);
         return db.query(sql);
       },
       release(){assert.ok(!key||!locks.has(key));},
     };
   },
 };
 const settings={origin:'https://example.invalid',serverEnv:env,db,
 personalDriveFetch:async(url:string,init:RequestInit)=>{
   const target=new URL(url);
   if(target.pathname==='/drive/v3/files'){
     fixture.queries.push(target.searchParams.get('q')!);
     return fixture.list();
   }
   if(init.method==='POST'){
     fixture.writes++;
     assert.match(await (init.body as Blob).text(),/전용 저장 시험/);
     return fixture.upload();
   }
   if(url.endsWith('alt=media'))return new Response(text);
   return Response.json({mimeType:url.includes('/root123?')?'application/vnd.google-apps.folder':'text/plain',trashed:false,appProperties:{cibo:id},parents:[root],size:Buffer.byteLength(text),sha256Checksum:hash});
 }} as unknown as Settings;
 personalDriveRoutes(settings,()=>owner);
 const run=appFiles.get(settings)!;
 return Object.assign(fixture,{save:()=>run(owner,'test',input),run:(args:Parameters<typeof run>[2])=>run(owner,'test',args)});
}

test('personal app folder rejects missing write and foreign roots, creates and reads UTF-8',async()=>{
 const f=textFolder();
 f.service_scopes.pop();
 await assert.rejects(f.save());
 f.service_scopes.push('storage:write');
 await assert.rejects(f.run({...f.input,drive:randomUUID()}));
 assert.equal(f.writes,0);
 assert.equal((await f.save()).verified,true);
 assert.equal((await f.run({drive:f.input.drive,file:'file'})).content,f.input.text);
 await assert.rejects(f.save(),{status:409,message:/같은 이름/});
 assert.equal(f.writes,1);
 const google=googleDrive('client','fake','https://example.invalid');
 assert.equal(new URL(google.authorize('state','challenge','app')).searchParams.get('scope'),appScope);
});

test('Google TXT preflight checks the folder and escaped Unicode name before writing',async()=>{
 const f=textFolder();
 f.input.name="오늘's.txt".normalize('NFD');
 f.list=async()=>Response.json({files:[{id:'existing'}],nextPageToken:'more'});
 await assert.rejects(f.save(),{status:409,message:/같은 이름/});
 assert.ok(f.queries[0].startsWith("'root123' in parents and trashed=false and ("));
 assert.ok(f.queries[0].includes("name='오늘\\'s.txt'"));
 assert.ok(f.queries[0].includes("name='오늘\\'s.txt'".normalize('NFD')));
 assert.equal(f.writes,0);
});

test('Google TXT rejects incomplete listings and a revoked grant before upload',async()=>{
 const f=textFolder();
 for(const page of [{},{files:[],incompleteSearch:true},{files:[],nextPageToken:'more'}]){
   f.list=async()=>Response.json(page);
   await assert.rejects(f.save(),{status:409});
 }
 f.list=async()=>{f.service_scopes.pop();return Response.json({files:[]});};
 await assert.rejects(f.save(),{status:403});
 assert.equal(f.writes,0);
});

test('concurrent Google TXT creates share a name lock, released on completion',async()=>{
 const f=textFolder();
 const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 f.list=async()=>{started.resolve();await resume.promise;return Response.json({files:[]});};
 const first=f.save();
 try{
   await Promise.race([started.promise,first.then(()=>assert.fail('preflight missing'))]);
   await assert.rejects(f.save(),{status:409,message:/저장 중/});
 }
 finally{resume.resolve();}
 assert.equal((await first).verified,true);
 assert.equal(f.writes,1);
 f.list=async()=>Response.json({files:[{id:'existing'}]});
 await assert.rejects(f.save(),{status:409,message:/같은 이름의 파일이 있습니다/});
});

test('Google TXT never retries a lost response or verifies mismatched metadata',async()=>{
 for(const reply of [null,{id:'file',name:'wrong.txt',size:20},{id:'file',name:'sample.txt',size:1}]){
   const f=textFolder();
   f.upload=()=>{
     if(!reply)throw new Error('lost response');
     return Response.json({...reply,sha256Checksum:createHash('sha256').update(f.input.text).digest('hex')});
   };
   if(reply)assert.equal((await f.save()).verified,false);
   else await assert.rejects(f.save(),{status:409,message:/재시도하지/});
   assert.equal(f.writes,1);
 }
});

test('personal binary transfers require real file references, scoped grants, and exact bytes on both providers',async()=>{
 const env={CIBO_STORAGE_MASTER_KEY:randomBytes(32).toString('hex'),CIBO_GOOGLE_DRIVE_CLIENT_ID:'client',CIBO_GOOGLE_DRIVE_CLIENT_SECRET:'fake'};
 const owner=randomUUID(),google=randomUUID(),box=randomUUID(),root='root123';
 const seal=(provider:string,id:string,token:string)=>sealSecret(env,JSON.stringify(['personal-drive',provider,owner,id]),token);
 const ge={id:google,account_id:owner,provider:'google',root_id:root,root_name:'Test',credential_revision:1,
  sealed_token:seal('google',google,JSON.stringify({scope:appScope,appRoot:root,access:'test',refresh:'test',expiresAt:Date.now()+3600000}))};
 const grant={root,space:4 as number|null,readOriginal:true,create:true};
 const be={id:box,provider:'mybox',account_id:owner,root_id:root,root_name:'Test',mybox_revision:1,additional_roots:[],mybox_grants:[grant],sealed_token:seal('mybox',box,'test')};
 const original=Buffer.concat([Buffer.from('504b0304','hex'),Buffer.from('xl/workbook.xml'),randomBytes(176*1024)]);
 const hash=createHash('sha256').update(original).digest('hex'),name='test.xlsx';
 const attachment={file_id:'file_sample',download_url:'https://test.oaiusercontent.com/source'};
 let googleData:Buffer|undefined,boxData:Buffer|undefined,writes=0;
 const resource={resourceId:'saved',type:'file',name,parentId:root,size:original.length};
 const service_scopes=['storage:read'];
 const settings={origin:'https://example.invalid',serverEnv:env,db:{query:async(sql:string)=>({rows:sql.includes('mcp_acs_tkn')?[{service_scopes}]:sql.includes('drive_label')?[]:sql.includes("p.provider='mybox'")?[be]:[ge]})},
 personalDriveFetch:async(url:URL|string,init:RequestInit)=>{
   const path=new URL(url).pathname;
   if(String(url)===attachment.download_url){assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');return new Response(original);}
   if(path.endsWith('/folders/root123/resources'))return Response.json({resources:boxData?[resource]:[]});
   if(path.endsWith('/resources/root123'))return Response.json({resourceId:root,type:'folder',name:'folder',parentId:'top'});
   if(path.endsWith('/resources/saved'))return Response.json(resource);
   if(path.endsWith('/drive/files')){
     assert.equal(JSON.parse(String(init.body)).isOverwrite,false);
     return Response.json({uploadUrl:'https://up.naver.com/upload'});
   }
   if(path==='/upload'){
     boxData=Buffer.from(await ((init.body as FormData).get('Filedata') as Blob).arrayBuffer());writes++;return new Response();
   }
   if(path.endsWith('/saved/download'))return Response.json({downloadUrl:'https://down.naver.com/read'});
   if(path==='/read')return new Response(boxData && new Uint8Array(boxData));
   if(path==='/drive/v3/files')return Response.json({files:googleData?[{id:'saved'}]:[]});
   if(init.method==='POST')return new Response(null,{headers:{location:'https://www.googleapis.com/upload/drive/v3/files?upload_id=test'}});
   if(init.method==='PUT'){
     googleData=Buffer.from(init.body as Uint8Array);writes++;return Response.json({id:'saved',name,size:googleData.length,sha256Checksum:hash});
   }
   if(String(url).endsWith('alt=media'))return new Response(googleData && new Uint8Array(googleData));
   return Response.json({mimeType:path.endsWith(root)?'application/vnd.google-apps.folder':'application/octet-stream',name,trashed:false,appProperties:{cibo:google},parents:[root],size:original.length,sha256Checksum:hash});
 }} as unknown as Settings;
 personalDriveRoutes(settings,()=>owner);
 const run=(input:Parameters<NonNullable<ReturnType<typeof appFiles.get>>>[2])=>appFiles.get(settings)!(owner,'test',input);
 const input={drive:google,name,attachment,expectedSha256:hash};
 await assert.rejects(run(input));
 service_scopes.push('storage:write');
 await assert.rejects(run({...input,drive:box,root}));
 grant.space=null;
 await assert.rejects(run({...input,expectedSha256:'0'.repeat(64)}));
 await assert.rejects(run({...input,attachment:{...attachment,download_url:'sandbox:/mnt/data/demo.xlsx'}}));
 await assert.rejects(run({...input,attachment:{...attachment,download_url:'https://example.invalid/test'}}));
 assert.equal(writes,0);
 for(const target of [{drive:google},{drive:box,root}]){
   assert.equal((await run({...input,...target})).verified,true);
   assert.equal((await run({...target,file:'saved',expectedSha256:hash})).verified,true);
   assert.equal((await run({...target,file:'saved',expectedSha256:'0'.repeat(64)})).verified,false);
   await assert.rejects(run({...input,...target}));
 }
 assert.equal(writes,2);
 assert.deepEqual(googleData,original);
 assert.deepEqual(boxData,original);
 grant.readOriginal=false;
 await assert.rejects(run({drive:box,root,file:'saved'}));
});
