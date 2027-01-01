import {joinTeam} from './team-invite.fixture.test.js';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import express from 'express';
import pg from 'pg';
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from './database.js';
import { createEntry } from './drive-create.js';
import { driveRouter } from './drive.js';
import { indexNext, type EmbeddingProvider } from './embeddings.js';
import { extractNext } from './document-text.js';
import { objectStorage } from './object-storage.js';
import { scopedLexicalQueries, scopedLexicalPredicate } from './evidence-search.js';

test('drive-specific approval preserves existing access and enforces CRUD plus web/MCP revocation', {timeout:90000}, async t => {
  for (const address of [process.env.DATABASE_URL!,process.env.S3_ENDPOINT!])
    assert.ok(['127.0.0.1','localhost'].includes(new URL(address).hostname));
  const suffix=randomUUID().replaceAll('-','').slice(0,12);
  const schema='root_acl_'+suffix;
  const admin=new pg.Pool({connectionString:process.env.DATABASE_URL});
  const appRole='acl_app_'+suffix;
  const password=randomBytes(24).toString('hex');
  await admin.query(`CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${appRole}`);
  await admin.query(`DO $$ BEGIN
    PERFORM pg_advisory_xact_lock(383201);
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped') THEN
      CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
  END $$`);
  await admin.query(`GRANT cibo_drive_scoped TO ${appRole} WITH SET TRUE`);
  const appUrl=new URL(process.env.DATABASE_URL!);
  appUrl.username=appRole;appUrl.password=password;
  const db=new pg.Pool({connectionString:appUrl.href,options:'-c search_path='+schema});
  t.after(async()=>{
    await db.end();
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.query('DROP ROLE '+appRole);
    await admin.end();
  });
  const capability=(await db.query('SELECT rolcreaterole,rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0];
  assert.deepEqual(capability,{rolcreaterole:false,rolsuper:false});
  await migrate(db);
  await migrate(db);
  // The prefilter must preserve every match from the original simple parser.
  const lexicalQueries = scopedLexicalQueries.replaceAll('$10','$1').replaceAll('$11','$2');
  const lexicalPredicate = scopedLexicalPredicate.replaceAll('$10','$1').replaceAll('$11','$2');
  const bodies = ['nas ds925+ seagate 4tb', 'synology nas ds925', '한국자산관리공사 유지보수',
    '한국자산관리공사-유지보수', 'spring framework 5.3.37', 'https://spring.io/nas',
    '20251219 2023-09-15', 'nas@example.test', '', null];
  for (const [terms, identifiers] of [
    [['nas','ds925'], ['seagate','4tb']], [['한국자산관리공사','유지보수'], []],
    [['spring','framework'], ['20251219']], [['nas'], ['2023','09','15']], [[], []],
    [['spring.io'], ['nas@example.test']],
  ]) {
    const {rows} = await db.query(`WITH ${lexicalQueries} samples AS (
      SELECT lower(normalize(body,NFC)) AS search_body FROM unnest($3::text[]) body
    ) SELECT search_body, COALESCE(
      to_tsvector('simple',search_body) @@ plainto_tsquery('simple',array_to_string($1::text[],' ')) OR
      to_tsvector('simple',search_body) @@ plainto_tsquery('simple',array_to_string($2::text[],' ')),false) AS expected,
      COALESCE(${lexicalPredicate},false) AS actual FROM samples s CROSS JOIN scoped_lexical_queries q`,
      [terms, identifiers, bodies]);
    for (const row of rows) assert.equal(row.actual,row.expected,JSON.stringify({terms,identifiers,row}));
  }
  const {rows:[visibilityPolicy]}=await db.query("SELECT obj_description(oid,'pg_policy') AS marker,pg_get_expr(polqual,polrelid) AS visibility FROM pg_policy WHERE polrelid='doc_sctn_idx'::regclass AND polname='scoped_document'");
  assert.equal(visibilityPolicy.marker,'072: uncorrelated visible parent document set');
  assert.match(visibilityPolicy.visibility,/IN.*SELECT/is);
  const env={...process.env,S3_BUCKET:'acl-a-'+suffix,CIBO_STORAGE_2_S3_BUCKET:'acl-b-'+suffix};
  for(const key of ['ENDPOINT','REGION','ACCESS_KEY_ID','SECRET_ACCESS_KEY'])
    Object.assign(env,{['CIBO_STORAGE_2_S3_'+key]:process.env['S3_'+key]});
  const storage=objectStorage(env,db);
  const buckets=[env.S3_BUCKET,env.CIBO_STORAGE_2_S3_BUCKET];
  for(const Bucket of buckets) await storage.s3.send(new CreateBucketCommand({Bucket}));
  t.after(async()=>{
    for(const Bucket of buckets){
      const {Contents}=await storage.s3.send(new ListObjectsV2Command({Bucket}));
      for(const {Key} of Contents??[]) await storage.s3.send(new DeleteObjectCommand({Bucket,Key}));
      await storage.s3.send(new DeleteBucketCommand({Bucket}));
    }
    storage.closeStorage();
  });
  const {rows:[{id:rootA}]}=await db.query('SELECT artcl_idntfr AS id FROM doc_artcl WHERE storage_id=1 AND up_artcl_idntfr IS NULL');
  const {rows:[{storageId:storeB}]}=await db.query("INSERT INTO object_storage(display_name,provider,connection_state,owner_space_idntfr) VALUES('NAVER 시험','naver','active',1) RETURNING storage_id AS \"storageId\"");
  assert.equal(storeB,2);
  const {rows:[{id:rootB}]}=await db.query("INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES(1,$1,'NAVER 시험') RETURNING artcl_idntfr AS id",[storeB]);
  const {rows:[{id:legacy}]}=await db.query("INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('https://accounts.google.com','legacy','legacy@example.test','active','editor') RETURNING acnt_idntfr AS id");
  await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'editor')",[legacy]);
  const fileA=await createEntry({...storage,db},{id:legacy,space_id:1},rootA,'OCI 근거.txt',Buffer.from('검수 기한은 납품 후 10일입니다.'));
  const fileB=await createEntry({...storage,db},{id:legacy,space_id:1},rootB,'NAVER 근거.txt',Buffer.from('검수 기한은 납품 후 7일입니다.'));
  const embeddings:EmbeddingProvider={model:'fixture-root-acl',async embed(texts){return texts.map(()=>[1,1]);}};
  while(await extractNext(db,async(key,id,tx)=>{
    const {s3,bucket}=await storage.resolveStorage(id,tx);
    return (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable;
  })) {}
  while(await indexNext(db,embeddings)) {}
  const app=express(),server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+ (server.address() as AddressInfo).port;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  app.use('/api',driveRouter({...storage,db,origin,embeddings,clientId:'fixture',masterSubject:'master',verify:async subject=>({subject,email:subject+'@example.test'})}));
  app.use(express.static(fileURLToPath(new URL('../../web/out/',import.meta.url))));
  const request=(path:string,cookie:string,method='GET',body?:unknown)=>fetch(origin+'/api/'+path,{method,headers:{Origin:origin,Cookie:cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
  async function login(subject:string){
    const res=await request('login','','POST',{credential:subject});assert.equal(res.status,204);
    return res.headers.get('set-cookie')!.split(';')[0];
  }
  const master=await login('master'),oldSession=await login('legacy'),member=await login('member'),unconfigured=await login('unconfigured');
  const {id:masterId}=await (await request('me',master)).json();
  const {id:memberId}=await (await request('me',member)).json();
  const session=(cookie:string)=>(path:string,data?:object)=>request(path,cookie,data?'POST':'GET',data);
  const join=(cookie:string,id:string,space=1)=>joinTeam(session(master),session(cookie),id,space);
  assert.equal((await request('admin/team-invites',master,'POST',{recipient:masterId,space:1})).status,400);
  assert.equal((await request('admin/accounts/'+masterId,master,'POST',{status:'active',role:'admin',access:true})).status,409);
  await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'admin')",[masterId]);
  const {id:unconfiguredId}=await (await request('me',unconfigured)).json();
  assert.equal((await request('admin/accounts/'+unconfiguredId,master,'POST',{status:'active',role:'editor',access:true})).status,409);
  await join(unconfigured,unconfiguredId);
  assert.equal((await request('admin/accounts/'+unconfiguredId,master,'POST',{status:'active',role:'editor',access:true})).status,204);
  assert.deepEqual(await (await request('storage-roots',unconfigured)).json(),[]);
  assert.equal((await request('folder',unconfigured)).status,404);
  await request('admin/accounts/'+unconfiguredId,master,'POST',{status:'active',role:'editor',access:false});
  assert.equal((await request('admin/accounts/'+unconfiguredId,master,'POST',{status:'active',role:'editor',access:true})).status,409);
  await join(unconfigured,unconfiguredId);
  assert.equal((await request('admin/accounts/'+unconfiguredId,master,'POST',{status:'active',role:'editor',access:true})).status,204);
  assert.deepEqual(await (await request('storage-roots',unconfigured)).json(),[]);
  const all=await (await request('folder',oldSession)).json();
  assert.equal(all.roots.length,2);
  const original=await request('files/'+fileA.id,oldSession);
  assert.equal(original.status,200);assert.equal(await original.text(),'검수 기한은 납품 후 10일입니다.');
  const config=(read:boolean,create=false,update=false,remove=false)=>({storageId:1,read,create,update,delete:remove});
  const grant=async (rights:ReturnType<typeof config>[])=>{
    const res=await request('admin/accounts/'+memberId,master,'POST',{status:'active',role:'viewer',access:true,drivePermissions:rights});
    assert.equal(res.status,204,await res.text());
  };
  await join(member,memberId);
  assert.deepEqual(await (await request('storage-roots',member)).json(),[]);
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const browserContext=await browser.newContext({locale:'ko-KR'});
  await browserContext.request.post(origin+'/api/login',{headers:{Origin:origin},data:{credential:'master'}});
  const page=await browserContext.newPage();
  await page.goto(origin);
  await page.locator('#desktop-sidebar summary[aria-label="계정 메뉴"]').click();
  await page.getByRole('button',{name:'설정',exact:true}).click();
  await page.getByRole('navigation',{name:'설정 메뉴'}).getByRole('button',{name:'멤버 관리',exact:true}).click();
  await page.getByRole('button',{name:'member@example.test 권한 편집',exact:true}).click();
  const approval=page.getByRole('dialog',{name:'사용자 권한 편집'});
  const checkSwitches=async (root:import('playwright-core').Locator)=>{
    const states=await root.getByRole('switch').evaluateAll(nodes=>nodes.map(el=>{
      const rect=el.getBoundingClientRect(), track=el.nextElementSibling!.getBoundingClientRect();
      return {hidden:getComputedStyle(el).opacity==='0',width:rect.width,track:track.width,height:rect.height};
    }));
    assert.ok(states.length && states.every(s=>s.hidden&&s.width===s.track&&s.width>=44&&s.height>=36),JSON.stringify(states));
  };
  await checkSwitches(approval);
  const basic=approval.getByLabel('계정 기본 역할',{exact:true});
  await basic.selectOption('admin');
  await approval.getByText(/서비스 운영자에게만 지정/).waitFor();
  await basic.selectOption('viewer');
  await approval.getByText(/조회자와 편집자는 모두/).waitFor();
  const roleGuide=approval.getByText('팀 역할 3가지 비교',{exact:true});
  await roleGuide.click();
  assert.equal(await approval.locator('.member-role-help dt').count(),3);
  const teamAccess=approval.getByLabel('팀 공간 접근',{exact:true});
  assert.equal(await teamAccess.isChecked(),true);
  await teamAccess.uncheck();
  await approval.getByText(/팀 공간 접근이 꺼져/).waitFor();
  if(process.env.CIBO_MEMBER_SHOTS) await approval.screenshot({path:process.env.CIBO_MEMBER_SHOTS+'/roles.png'});
  if(process.env.CIBO_MEMBER_SHOTS) await approval.locator('.member-role-help').last().screenshot({path:process.env.CIBO_MEMBER_SHOTS+'/compare.png'});
  await roleGuide.click();
  await approval.getByLabel('상태').selectOption('active');
  assert.equal(await approval.getByLabel('팀 공간 접근').isChecked(),false);
  await approval.getByRole('checkbox',{name:'OCI 읽기',exact:true}).check();
  assert.equal(await approval.getByLabel('팀 공간 접근').isChecked(),true);
  assert.equal(await approval.getByRole('checkbox',{name:'NAVER 시험 읽기',exact:true}).isChecked(),false);
  await approval.getByRole('checkbox',{name:'NAVER 시험 읽기',exact:true}).check();
  for(const action of ['생성','수정','삭제']) await approval.getByRole('checkbox',{name:'NAVER 시험 '+action,exact:true}).check();
  await approval.locator('.member-role-help p[aria-live]').filter({hasText:'생성만 허용'}).waitFor();
  const approved=page.waitForResponse(r=>r.url().endsWith('/api/admin/accounts/'+memberId)&&r.request().method()==='POST');
  await approval.getByRole('button',{name:'저장',exact:true}).click();
  assert.equal((await approved).status(),204);
  await approval.waitFor({state:'hidden'});
  await browserContext.close();
  assert.equal((await request('admin/accounts/'+memberId,master,'POST',{status:'active',role:'viewer',access:true})).status,204);
  const rootList=await (await request('folder',member)).json();
  assert.equal(rootList.roots.length,2);
  assert.equal((await request('files/'+fileA.id+'/text',member)).status,200);
  assert.equal((await request('folders',member,'POST',{parent:rootA,name:'금지'})).status,403);
  assert.equal((await request('entries/'+fileA.id+'/rename',member,'POST',{name:'금지.txt'})).status,403);
  assert.equal((await request('entries/'+fileA.id+'/trash',member,'POST',{})).status,403);
  const created=await request('folders',member,'POST',{parent:rootB,name:'허용 폴더'});
  assert.equal(created.status,201,await created.clone().text());
  const {id:folderB}=await created.json();
  assert.equal((await request('entries/'+folderB+'/rename',member,'POST',{name:'수정 폴더'})).status,204);
  // Mint a read/write OAuth-style fixture credential using the same digest convention
  // as an existing approved MCP connection, and reuse it across grant changes.
  const token='cibo_mcp_'+randomBytes(32).toString('base64url');
  await db.query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,wrt_aprv_yn,edit_aprv_yn,trash_aprv_yn,original_read_yn) VALUES($1,1,'fixture',$2,true,true,true,true)",[memberId,createHash('sha256').update(token).digest('hex')]);
  const mcp=new Client({name:'root-acl-test',version:'1'});
  await mcp.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}));
  t.after(()=>mcp.close());
  const search=async()=>mcp.callTool({name:'search_files',arguments:{query:'근거'}});
  await db.query("INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete) VALUES($1,1,'work',true,true,true)",[rootB]);
  const mcpAllowed=await mcp.callTool({name:'create_folder',arguments:{parentId:rootB,name:'MCP 허용'}});
  assert.notEqual(mcpAllowed.isError,true,JSON.stringify(mcpAllowed));
  const mcpDenied=await mcp.callTool({name:'create_folder',arguments:{parentId:rootA,name:'MCP 금지'}});
  assert.equal(mcpDenied.isError,true);
  const warmQuestion={question:'납품 검수 기한',limit:5};
  const comparisonQuestions=['납품 검수 기한','검수 기한은 언제인가'];
  const batch=()=>mcp.callTool({name:'search_comparison_evidence',arguments:{questions:comparisonQuestions,limit:5}});
  const initialBatch=await batch();
  assert.notEqual(initialBatch.isError,true);
  assert.match(JSON.stringify(initialBatch),new RegExp(fileA.id));
  assert.match(JSON.stringify(initialBatch),new RegExp(fileB.id));
  const batchData=initialBatch.structuredContent as {targets:Array<{index:number;status:string;results:unknown[]}>};
  for(const [index,question] of comparisonQuestions.entries()){
    const single=await mcp.callTool({name:'search_passages',arguments:{question,limit:5}});
    assert.equal(batchData.targets[index].status,'ok');
    assert.deepEqual(batchData.targets[index].results,single.structuredContent?.results);
  }

  const previousSearchCache=process.env.CIBO_SEARCH_CACHE;
  try {
    for(const cache of ['false','true']){
      process.env.CIBO_SEARCH_CACHE=cache;
      const separateMs:number[]=[],batchMs:number[]=[];
      const separate=async()=> {
        for(const question of comparisonQuestions){
          const result=await mcp.callTool({name:'search_passages',arguments:{question,limit:5}});
          assert.notEqual(result.isError,true);
        }
      };
      for(let trial=0;trial<4;trial++){
        const measureSeparate=async()=>{const start=performance.now();await separate();separateMs.push(performance.now()-start);};
        const measureBatch=async()=>{const start=performance.now();const result=await batch();assert.notEqual(result.isError,true);batchMs.push(performance.now()-start);};
        if(trial%2===0){await measureSeparate();await measureBatch();}
        else {await measureBatch();await measureSeparate();}
      }
      const median=(samples:number[])=>{const sorted=[...samples].sort((a,b)=>a-b);return Number(((sorted[1]+sorted[2])/2).toFixed(1));};
      t.diagnostic(JSON.stringify({cache:cache==='true'?'warm':'disabled',trials:4,separateCalls:2,batchCalls:1,separateP50Ms:median(separateMs),batchP50Ms:median(batchMs)}));
    }
  } finally {
    if(previousSearchCache===undefined) delete process.env.CIBO_SEARCH_CACHE;
    else process.env.CIBO_SEARCH_CACHE=previousSearchCache;
  }
  const labelId=(await db.query("INSERT INTO drive_label(space_id,name,color,aliases) VALUES(1,'교육청','blue',ARRAY['GOE']) RETURNING id")).rows[0].id;
  const labeled=async(label='GOE')=>{
    const result=await mcp.callTool({name:'get_label_context',arguments:{label,question:'납품 검수 기한'}});
    assert.notEqual(result.isError,true,JSON.stringify(result.content).slice(0,250));
    return result.structuredContent as {teamEvidence?:{results:{fileId:string;text:string;previewUrl:string}[]}};
  };
  const integrated=async(label='GOE',includeOutsideTeam=false)=>{
    const r=await mcp.callTool({name:'search_label_evidence',arguments:{label,teamQuestion:'납품 검수 기한',includeOutsideTeam}});
    assert.notEqual(r.isError,true,JSON.stringify(r.content).slice(0,250));
    return r.structuredContent!.sources as {scope:string;items:{id:string;citation:string;text:string}[]}[];
  };
  assert.deepEqual(await integrated('없는 라벨',true),[]);
  await db.query("INSERT INTO drive_label(space_id,name,color) VALUES(1,'OCI','blue')");
  assert.deepEqual((await integrated('OCI'))[0].items,[]);
  const extra=await integrated('OCI',true);
  assert.equal(extra[1].scope,'outside_label');
  assert.ok(extra[1].items.some(x=>x.id===fileA.id&&x.text.includes('10일')&&x.citation.includes(fileA.id)));
  assert.ok(!JSON.stringify(extra).includes(fileB.id));
  assert.equal((await labeled('없는 라벨')).teamEvidence,undefined);
  assert.deepEqual((await labeled()).teamEvidence?.results,[]);
  await db.query('INSERT INTO team_item_label(space_id,item_id,label_id) VALUES(1,$1,$2)',[rootA,labelId]);
  const weeklyLabel=async()=>mcp.callTool({name:'search_label_evidence',arguments:{
    label:'GOE',weekly:{start:'2026-12-21',end:'2026-12-27'},
  }});
  const weekly=await weeklyLabel();
  assert.notEqual(weekly.isError,true);
  assert.ok(JSON.stringify(weekly.structuredContent).includes(fileA.id));
  assert.ok(!JSON.stringify(weekly.structuredContent).includes(fileB.id));
  const inherited=(await labeled()).teamEvidence!.results;
  assert.equal((await integrated())[0].items[0].id,fileA.id);
  assert.ok(inherited.length && inherited.every(hit=>hit.fileId===fileA.id && hit.previewUrl.includes(fileA.id)));
  await db.query('UPDATE drive_label SET inherit=false WHERE id=$1',[labelId]);
  assert.ok(!JSON.stringify((await weeklyLabel()).structuredContent).includes(fileA.id));
  assert.deepEqual((await labeled()).teamEvidence?.results,[]);
  await db.query('INSERT INTO team_item_label(space_id,item_id,label_id) VALUES(1,$1,$2),(1,$3,$2)',[fileA.id,labelId,fileB.id]);
  assert.deepEqual(new Set((await labeled('교육청')).teamEvidence!.results.map(x=>x.fileId)),new Set([fileA.id,fileB.id]));
  const separateTimes:number[]=[],combinedTimes:number[]=[];
  const separateLabelReads=async()=>{
    const context=await mcp.callTool({name:'get_label_context',arguments:{label:'GOE'}});
    const files=context.structuredContent?.team as {id:string;folder:boolean}[];
    const responses=await Promise.all(files.filter(f=>!f.folder).map(f=>
      mcp.callTool({name:'search_passages',arguments:{...warmQuestion,fileId:f.id}})));
    assert.equal(responses.length,2);
    for(const response of responses) assert.ok((response.structuredContent?.results as unknown[]).length);
  };
  for(let trial=0;trial<6;trial++){
    const separate=async()=>{const start=performance.now();await separateLabelReads();separateTimes.push(performance.now()-start);};
    const combined=async()=>{const start=performance.now();const result=await labeled();combinedTimes.push(performance.now()-start);
      assert.deepEqual(new Set(result.teamEvidence!.results.map(x=>x.fileId)),new Set([fileA.id,fileB.id]));};
    if(trial%2){await combined();await separate();}else{await separate();await combined();}
  }
  t.diagnostic(JSON.stringify({labelSearch:true,separateTimes,combinedTimes}));
  await db.query("INSERT INTO drive_label(space_id,name,color,aliases) VALUES(1,'다른 사업','blue',ARRAY['GOE'])");
  assert.deepEqual(await integrated('GOE',true),[]);
  assert.equal((await labeled()).teamEvidence,undefined);
  await db.query("DELETE FROM drive_label WHERE space_id=1 AND name='다른 사업'");
  const factArgs={questions:['OCI 납품 검수 기한','NAVER 납품 검수 기한'],hints:[{filenameTerms:['OCI','근거']},{filenameTerms:['NAVER','근거']}],
    fields:[{label:'검수 기한',aliases:['납품 후']}],limit:3};
  const facts=await mcp.callTool({name:'search_comparison_evidence',arguments:factArgs});
  assert.notEqual(facts.isError,true);
  const targets=facts.structuredContent?.targets as Array<{identity:{status:string};documents:Array<{fileId:string;fieldCoverage:Array<{excerpt:string}>}>}>;
  assert.deepEqual(targets.map(target=>target.identity.status),['unique_filename_match','unique_filename_match']);
  assert.deepEqual(targets.map(target=>target.documents[0].fileId),[fileA.id,fileB.id]);
  assert.match(targets[0].documents[0].fieldCoverage[0].excerpt,/10일/);
  assert.match(targets[1].documents[0].fieldCoverage[0].excerpt,/7일/);
  const staleRevision=await mcp.callTool({name:'read_file_text',arguments:{fileId:fileA.id,expectedRevision:999}});
  assert.equal(staleRevision.isError,true);
  assert.equal(staleRevision.structuredContent?.error?.code,'CONFLICT');
  const initialPassage=await mcp.callTool({name:'search_passages',arguments:warmQuestion});
  assert.match(JSON.stringify(initialPassage),new RegExp(fileA.id));
  assert.match(JSON.stringify(initialPassage),new RegExp(fileB.id));
  const compareArgs={question:'납품 검수 기한을 비교',fileIds:[fileA.id,fileB.id],includeWorkDocuments:true};
  const initialComparison=await mcp.callTool({name:'compare_documents',arguments:compareArgs});
  assert.match(JSON.stringify(initialComparison),new RegExp(fileA.id));assert.match(JSON.stringify(initialComparison),new RegExp(fileB.id));
  const before=await search();
  assert.match(JSON.stringify(before),/OCI 근거/);assert.match(JSON.stringify(before),/NAVER 근거/);
  const download=await mcp.callTool({name:'prepare_file_download',arguments:{fileId:fileA.id}});
  assert.notEqual(download.isError,true);
  const ticket= {...download.structuredContent,...download._meta} as {downloadUrl:string;downloadToken:string};
  const shared=await request('files/'+fileA.id+'/shares',member,'POST',{expiresAt:new Date(Date.now()+60000).toISOString(),allowDownload:true});
  // Read-only on OCI must not permit the creation of a share, even when the other root is editable.
  assert.equal(shared.status,403);
  // Two unrelated filenames with current bilingual catalog titles.
  const setTitle=async(id:string,title:string,aliases:string[],stale=false)=>{
    await db.query(`UPDATE doc_artcl_txt t SET catalog_rev_no=a.cn_ver_no+$3::int,
      catalog_json=$2::jsonb FROM doc_artcl a WHERE t.artcl_idntfr=a.artcl_idntfr AND a.artcl_idntfr=$1`,
      [id,JSON.stringify({bibliography:{title,titleAliases:aliases}}),stale?1:0]);
  };
  const titleIds=async(query:string)=>{
    const res=await mcp.callTool({name:'search_files',arguments:{query}});
    assert.notEqual(res.isError,true,JSON.stringify(res.content).slice(0,220));
    return (res.structuredContent?.entries as {id:string}[]).map(item=>item.id);
  };
  await setTitle(fileA.id,'AI Engineering',['실무 인공지능 설계','JavaScript Manual']);
  await setTitle(fileB.id,'The AI Engineers Handbook',['운영 지침서'],true);
  assert.deepEqual(await titleIds('운영 지침서'),[]);
  await setTitle(fileB.id,'The AI Engineers Handbook',['운영 지침서']);
  for(const query of ['AI Engineer’s Handbook',"AI Engineer's Handbook",'AI_엔지니어-핸드북','운영지침서'])
    assert.deepEqual(await titleIds(query),[fileB.id]);
  assert.deepEqual(await titleIds('AI Engineering'),[fileA.id,fileB.id]);
  assert.deepEqual(new Set(await titleIds('AI 엔지니어링')),new Set([fileA.id,fileB.id]));
  const compareTitles=async()=>{
    const res=await mcp.callTool({name:'search_comparison_evidence',arguments:{
      questions:['AI 엔지니어링의 납품 검수 기한','핸드북의 납품 검수 기한'],
      hints:[{filenameTerms:['AI','엔지니어링']},{filenameTerms:["Engineer’s",'핸드북']}],
      fields:[{label:'검수 기한'}],limit:2}});
    return res.structuredContent?.targets as typeof targets;
  };
  const boundaries=await mcp.callTool({name:'search_comparison_evidence',arguments:{
    questions:['Java Manual','Engineering aliases'],
    hints:[{filenameTerms:['Java','Manual']},{filenameTerms:['Engineering','엔지니어링']}],
  }});
  assert.deepEqual((boundaries.structuredContent?.targets as typeof targets).map(t=>t.identity.status),
    ['no_filename_match','unscoped']);
  const namedComparison=async(requiredTitle:string)=>{
    const response=await mcp.callTool({name:'search_comparison_evidence',arguments:{
      questions:['OCI 납품 기한','도서 검수 기한'],
      hints:[{fileId:fileA.id},{requiredTitle}],fields:[{label:'검수 기한'}],
    }});
    assert.notEqual(response.isError,true);
    return response.structuredContent as {missingEvidence:number[];targets:Array<{
      status:string;results:Array<{fileId:string;text:string;previewUrl:string}>}>};
  };
  const named=await namedComparison('The AI Engineer’s Handbook');
  assert.deepEqual(named.missingEvidence,[]);
  assert.deepEqual(named.targets.map(target=>target.results[0].fileId),[fileA.id,fileB.id]);
  assert.match(named.targets[1].results[0].text,/7일/);
  assert.ok(named.targets[1].results[0].previewUrl.includes(fileB.id));
  const absent=await namedComparison('The AI Engineer’s Handbook v10');
  assert.equal(absent.targets[1].status,'title_not_found');
  assert.deepEqual((absent as {expanded?:number[]}).expanded,[]);
  assert.deepEqual(absent.missingEvidence,[1]);
  await setTitle(fileA.id,'AI Engineering',["The AI Engineer's Handbook: Second edition"]);
  const ambiguous=await namedComparison('AI Engineers Handbook');
  assert.equal(ambiguous.targets[1].status,'title_ambiguous');
  assert.deepEqual(ambiguous.targets[1].results,[]);
  await setTitle(fileA.id,'AI Engineering',['실무 인공지능 설계']);
  const books=await compareTitles();
  assert.equal(books[0].identity.status,'ambiguous_filename_match');
  assert.deepEqual(new Set(books[0].documents.map(d=>d.fileId)),new Set([fileA.id,fileB.id]));
  assert.deepEqual(books[1].documents.map(d=>d.fileId),[fileB.id]);
  assert.match(books[1].documents[0].fieldCoverage[0].excerpt,/7일/);
  await grant([config(false),{storageId:2,read:true,create:true,update:false,delete:false}]);
  assert.deepEqual(await titleIds('AI 엔지니어링'),[fileB.id]);
  assert.ok(!JSON.stringify(await compareTitles()).includes(fileA.id));
  await db.query('UPDATE doc_artcl_txt SET catalog_rev_no=NULL,catalog_json=NULL WHERE artcl_idntfr=ANY($1::uuid[])',[[fileA.id,fileB.id]]);
  assert.deepEqual((await integrated('OCI',true))[1].items,[]);
  assert.deepEqual((await integrated())[0].items.map(i=>i.id),[fileB.id]);
  const afterRevocation=await labeled();
  assert.ok(!JSON.stringify(afterRevocation).includes(fileA.id));
  assert.deepEqual(new Set(afterRevocation.teamEvidence!.results.map(x=>x.fileId)),new Set([fileB.id]));
  assert.equal((await fetch(ticket.downloadUrl,{headers:{Authorization:'Bearer '+ticket.downloadToken}})).status,403);
  const after=await (await request('folder',member)).json();
  assert.deepEqual(after.roots.map((r:{storageId:number})=>r.storageId),[2]);
  assert.equal(after.current.id,rootB);
  assert.equal((await request('folder?id='+rootA,member)).status,404);
  assert.equal((await request('files/'+fileA.id,member)).status,404);
  assert.equal((await request('files/'+fileA.id+'/text',member)).status,404);
  const webSearch=await (await request('search?q=근거',member)).json();
  assert.ok(!JSON.stringify(webSearch).includes('OCI 근거'));assert.match(JSON.stringify(webSearch),/NAVER 근거/);
  const mcpSearch=await search();assert.ok(!JSON.stringify(mcpSearch).includes('OCI 근거'));assert.match(JSON.stringify(mcpSearch),/NAVER 근거/);
  const afterComparison=await mcp.callTool({name:'compare_documents',arguments:compareArgs});
  assert.ok(!JSON.stringify(afterComparison).includes(fileA.id));assert.match(JSON.stringify(afterComparison),new RegExp(fileB.id));
  const read=await mcp.callTool({name:'read_file_text',arguments:{fileId:fileA.id}});
  assert.equal(read.isError,true);
  const allowedRead=await mcp.callTool({name:'read_file_text',arguments:{fileId:fileB.id}});
  assert.notEqual(allowedRead.isError,true);
  const urls=allowedRead.structuredContent?.citations as string[];
  assert.ok(urls.length>0);
  assert.deepEqual(allowedRead.structuredContent?.citationMarkdown,
    urls.map(url=>`[줄 1](${url})`));
  const remainingFacts=await mcp.callTool({name:'search_comparison_evidence',arguments:factArgs});
  assert.ok(!JSON.stringify(remainingFacts).includes(fileA.id));
  assert.match(JSON.stringify(remainingFacts),new RegExp(fileB.id));
  const remainingBatch=await batch();
  assert.notEqual(remainingBatch.isError,true);
  assert.ok(!JSON.stringify(remainingBatch).includes(fileA.id));
  assert.match(JSON.stringify(remainingBatch),new RegExp(fileB.id));
  const passage=await mcp.callTool({name:'search_passages',arguments:warmQuestion});
  assert.ok(!JSON.stringify(passage).includes(fileA.id));assert.match(JSON.stringify(passage),new RegExp(fileB.id));
  assert.equal((await request('entries/'+folderB+'/rename',member,'POST',{name:'수정 금지'})).status,403);
  assert.equal((await request('entries/'+folderB+'/trash',member,'POST',{})).status,403);
  assert.equal((await request('folders',member,'POST',{parent:rootB,name:'생성만 허용'})).status,201);
  const body=Buffer.from('pending fixture bytes');
  const pending=await mcp.callTool({name:'prepare_file_upload',arguments:{parentId:rootB,name:'예약 업로드.txt',size:body.length,sha256:createHash('sha256').update(body).digest('hex')}});
  assert.notEqual(pending.isError,true,pending.isError ? JSON.stringify(pending.content) : undefined);
  const upload= {...pending.structuredContent,...pending._meta} as {uploadUrl:string;uploadToken:string;contentType:string};
  await grant([config(false),{storageId:2,read:true,create:false,update:true,delete:false}]);
  assert.equal((await fetch(upload.uploadUrl,{method:'PUT',headers:{Authorization:'Bearer '+upload.uploadToken,'Content-Type':upload.contentType},body})).status,403);
  assert.equal((await request('entries/'+folderB+'/rename',member,'POST',{name:'수정만 허용'})).status,204);
  assert.equal((await request('entries/'+folderB+'/trash',member,'POST',{})).status,403);
  await grant([config(false),{storageId:2,read:true,create:false,update:false,delete:true}]);
  assert.equal((await request('folders',member,'POST',{parent:rootB,name:'생성 금지'})).status,403);
  assert.equal((await mcp.callTool({name:'create_folder',arguments:{parentId:rootB,name:'권한 회수 후 MCP 생성'}})).isError,true);
  assert.equal((await request('entries/'+fileB.id+'/trash',member,'POST',{})).status,204);
  assert.equal((await request('files/'+fileB.id,member)).status,404);
  const trashRights=async()=> (await (await request('trash',member)).json()).find((row:{id:string})=>row.id===fileB.id);
  assert.equal((await trashRights()).canRestore,false);
  assert.equal((await request('entries/'+fileB.id+'/restore',member,'POST',{})).status,403);
  await grant([config(false),{storageId:2,read:true,create:false,update:true,delete:false}]);
  const restoreOnly=await trashRights();
  assert.equal(restoreOnly.canRestore,true);
  assert.equal(restoreOnly.canPurge,false);
  await grant([config(false),{storageId:2,read:true,create:false,update:false,delete:true}]);
  assert.equal((await request('files/'+fileA.id,oldSession)).status,200);

  // Existing pending accounts stay pending, new users start in a personal space.
  await db.query("INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('https://accounts.google.com','prior-pending','prior-pending@example.test','pending','viewer')");
  const prior=await login('prior-pending');
  assert.equal((await (await request('me',prior)).json()).status,'pending');
  assert.equal((await request('admin/team-invites',member,'POST',{recipient:unconfiguredId,space:1})).status,403);
  assert.equal((await request('admin/accounts/pending-count',member)).status,403);
  assert.equal((await (await request('admin/accounts/pending-count',master)).json()).count,1);
  await db.query("INSERT INTO doc_space(doc_space_idntfr,doc_space_nm) VALUES(2,'두 번째 팀')");
  const {rows:[otherStorage]}=await db.query("INSERT INTO object_storage(display_name,provider,connection_state,owner_space_idntfr) VALUES('두 번째 저장소','naver','active',2) RETURNING storage_id");
  await db.query("INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES(2,$1,'두 번째 저장소')",[otherStorage.storage_id]);

  const adminContext=await browser.newContext({locale:'ko-KR'});
  await adminContext.request.post(origin+'/api/login',{headers:{Origin:origin},data:{credential:'master'}});
  const policyPage=await adminContext.newPage();
  await policyPage.goto(origin);
  await policyPage.getByRole('button',{name:'알림',exact:true}).click();
  await policyPage.getByRole('region',{name:'멤버 승인 알림'}).getByRole('button',{name:'승인 검토'}).click();
  const newUser=await login('invited');
  const newAccount=await (await request('me',newUser)).json();
  assert.equal(newAccount.status,'active');
  assert.equal(newAccount.service_role,'viewer');
  assert.equal(newAccount.space_id,null);
  assert.deepEqual(newAccount.teams,[]);
  await policyPage.locator('.account-settings').getByRole('button',{name:'새로고침',exact:true}).click();
  const invitations=policyPage.locator('.operation-block').filter({has:policyPage.getByRole('heading',{name:'팀 초대'})});
  await invitations.getByLabel('계정',{exact:true}).selectOption(newAccount.id);
  await invitations.getByLabel('팀',{exact:true}).selectOption('1');
  await invitations.getByRole('button',{name:'앱에서 초대'}).click();
  await invitations.getByRole('button',{name:'초대 취소'}).waitFor();
  const inbox=async()=> (await (await request('team-invites',newUser)).json()).invites;
  const [invitation]=await inbox();
  assert.equal((await request('team-invites/'+invitation.id,member,'POST',{accept:true})).status,404);
  assert.equal((await request('team-invites/'+invitation.id,newUser,'POST',{accept:false})).status,200);
  assert.deepEqual(await inbox(),[]);
  assert.equal((await (await request('me',newUser)).json()).space_id,null);
  await join(newUser,newAccount.id);
  assert.deepEqual(await (await request('storage-roots',newUser)).json(),[]);
  const memberships=async()=> (await db.query("SELECT doc_space_idntfr AS space,team_role_cd AS role,trash_purge_yn AS purge,root_acl_enabled AS scoped FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 ORDER BY doc_space_idntfr",[newAccount.id])).rows;
  assert.deepEqual(await memberships(),[{space:1,role:'viewer',purge:false,scoped:true}]);
  // Edit the secondary team without dropping the default role or promoting service status.
  const extraGrant={storageId:otherStorage.storage_id,read:true,create:false,update:false,delete:true};
  const adminEdit={status:'active',role:'viewer',teamRole:'viewer',access:true,purge:false,
    drivePermissions:[config(true)],additionalSpaces:[{spaceId:2,role:'admin',access:true,purge:true,drivePermissions:[extraGrant]}]};
  assert.equal((await request('admin/accounts/'+newAccount.id,master,'POST',adminEdit)).status,409);
  assert.deepEqual(await (await request('storage-roots',newUser)).json(),[]);
  await join(newUser,newAccount.id,2);
  assert.deepEqual(await memberships(),[1,2].map(space=>({space,role:'viewer',purge:false,scoped:true})));
  assert.equal((await request('admin/accounts/'+newAccount.id,master,'POST',adminEdit)).status,204);
  const updatedMember=(await (await request('admin/accounts',master)).json()).find((a:{id:string})=>a.id===newAccount.id);
  assert.equal(updatedMember.teamRole,'viewer');
  assert.equal(updatedMember.otherSpaces.find((space:{spaceId:number})=>space.spaceId===2).role,'admin');
  assert.equal((await request('admin/accounts/'+newAccount.id,master,'POST',{...adminEdit,additionalSpaces:[]})).status,204);
  assert.equal((await db.query("SELECT team_role_cd FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=2",[newAccount.id])).rows[0].team_role_cd,'admin');

  assert.deepEqual((await (await request('folder',newUser)).json()).roots.map((r:{storageId:number})=>r.storageId),[1]);
  assert.equal((await request('files/'+fileA.id+'/text',newUser)).status,200);
  assert.equal((await request('folder?id='+rootB,newUser)).status,404);
  const issue=await request('mcp-tokens',newUser,'POST',{name:'invite fixture'});
  assert.equal(issue.status,201);
  const grantedToken=await issue.json();
  const invitedMcp=new Client({name:'invite-fixture',version:'1'});
  await invitedMcp.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{Authorization:'Bearer '+grantedToken.token}}}));
  t.after(()=>invitedMcp.close());
  assert.notEqual((await invitedMcp.callTool({name:'read_file_text',arguments:{fileId:fileA.id}})).isError,true);
  assert.equal((await request('teams/active',newUser,'POST',{spaceId:2})).status,204);
  assert.deepEqual((await (await request('folder',newUser)).json()).roots.map((r:{storageId:number})=>r.storageId),[otherStorage.storage_id]);
  assert.equal((await request('teams/active',newUser,'POST',{spaceId:1})).status,204);
  assert.equal((await request('admin/accounts/'+newAccount.id,master,'POST',{status:'active',role:'viewer',access:false})).status,204);
  assert.equal((await request('files/'+fileA.id+'/text',newUser)).status,403);
  await assert.rejects(invitedMcp.callTool({name:'read_file_text',arguments:{fileId:fileA.id}}),{code:403});
  assert.equal((await (await request('me',await login('prior-pending'))).json()).status,'pending');
  // A scoped administrator remains restricted to explicitly selected drives.
  const scopedAdmin=await login('scoped-admin');
  const scopedId=(await (await request('me',scopedAdmin)).json()).id;
  await join(scopedAdmin,scopedId);
  const scopedGrant={status:'active',role:'admin',teamRole:'admin',access:true,drivePermissions:[config(true)]};
  assert.equal((await request('admin/accounts/'+scopedId,master,'POST',scopedGrant)).status,204);
  await policyPage.locator('.account-settings').getByRole('button',{name:'새로고침',exact:true}).click();
  await policyPage.getByRole('button',{name:'scoped-admin@example.test 권한 편집',exact:true}).click();
  const scopedDialog=policyPage.getByRole('dialog',{name:'사용자 권한 편집'});
  assert.equal(await scopedDialog.getByRole('checkbox',{name:'OCI 읽기',exact:true}).isChecked(),true);
  assert.equal(await scopedDialog.getByRole('checkbox',{name:'NAVER 시험 읽기',exact:true}).isChecked(),false);
  assert.equal(await scopedDialog.getByRole('checkbox',{name:'NAVER 시험 읽기',exact:true}).isEnabled(),true);
  assert.deepEqual((await (await request('folder',scopedAdmin)).json()).roots.map((r:{storageId:number})=>r.storageId),[1]);
  await adminContext.close();

  // Exact filename date/version boundaries are checked by the actual PG query,
  // including a misleading longer digit sequence and a v10 sibling.
  const precise=await createEntry({...storage,db},{id:legacy,space_id:1},rootA,'식별 보고서 2025.12.19 v1.txt',Buffer.from('정확한 대상'));
  await createEntry({...storage,db},{id:legacy,space_id:1},rootA,'식별 보고서 202512190 v10.txt',Buffer.from('유사 대상'));
  const legacyIssued=await request('mcp-tokens',oldSession,'POST',{name:'identity fixture'});
  assert.equal(legacyIssued.status,201);
  const legacyToken=(await legacyIssued.json()).token;
  const identityMcp=new Client({name:'identity-fixture',version:'1'});
  await identityMcp.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{Authorization:'Bearer '+legacyToken}}}));
  t.after(()=>identityMcp.close());
  const identityResult=await identityMcp.callTool({name:'search_comparison_evidence',arguments:{
    questions:['2025년 12월 19일 보고서','버전 v1 보고서'],
    hints:[{filenameTerms:['식별 보고서','2025-12-19']},{filenameTerms:['식별 보고서','v1']}],
    limit:1
  }});
  assert.notEqual(identityResult.isError,true);
  const resolved=identityResult.structuredContent?.targets as Array<{identity:{status:string;fileId:string}}>;
  assert.deepEqual(resolved.map(target=>target.identity.status),['unique_filename_match','unique_filename_match']);
  assert.deepEqual(resolved.map(target=>target.identity.fileId),[precise.id,precise.id]);

  // The correct passage is below the initial shortlist. Only this side should
  // be expanded; the other document, even when named, is never searched twice.
  const addPolicy=async(name:string,text:string)=>
    createEntry({...storage,db},{id:legacy,space_id:1},rootA,name,Buffer.from(text));
  const backupPolicy=await addPolicy('시스템 백업 규정.txt','데이터는 매일 다른 장소로 백업한다.');
  const scopedReport=await addPolicy('교육플랫폼 점검 보고서_251219.txt','로컬 백업 상태\nDB01 30일\n보관');
  await addPolicy('교육플랫폼 점검 보고서_251118.txt','DB 백업 보관 기간 10일');
  for(let i=1;i<=7;i++) await addPolicy('교육플랫폼 점검 보고서_250'+i+'19.txt',i+'월 백업 보관 기간 12일');
  const overview=('로그 보존 기간에 관한 담당자 교육 안내. '.repeat(30)+'\n\n').repeat(18);
  const policy=await addPolicy('로그 정책.txt',overview+'Audit log retention period is 90 days.');
  const recovery=await addPolicy('복구 정책.txt','복구 기한은 30분 이내입니다.');
  while(await extractNext(db,async(key,id,tx)=>{
    const {s3,bucket}=await storage.resolveStorage(id,tx);
    return (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable;
  })) {}
  while(await indexNext(db,embeddings)) {}
  const compound=await identityMcp.callTool({name:'search_passages',arguments:{
    fileId:recovery.id,question:'복구 기한과 예외 조건',fields:[{label:'복구 기한'},{label:'예외 조건'}],
  }});
  assert.notEqual(compound.isError,true);
  const mapped=compound.structuredContent as any;
  const [deadline,exception]=mapped.documents[0].conditionEvidence;
  assert.equal(deadline.quote,'복구 기한은 30분 이내입니다.');
  assert.equal(deadline.previewUrl,mapped.results[deadline.resultIndex].previewUrl);
  assert.ok(mapped.citations[deadline.resultIndex].markdown.endsWith('('+deadline.previewUrl+')'));
  assert.deepEqual(exception,{fieldIndex:1,label:'예외 조건',status:'unconfirmed'});
  assert.match(mapped.nextAction,/미확인/);
  const pairedArgs={questions:['시스템 백업 주기','교육플랫폼 2025년 12월 19일 DB 백업 보관 기간'],hints:[{fileId:backupPolicy.id},null],limit:1};
  const pair=await identityMcp.callTool({name:'search_comparison_evidence',arguments:pairedArgs});
  assert.notEqual(pair.isError,true,JSON.stringify(pair.content).slice(0,180));
  const paired=pair.structuredContent as any;
  assert.equal(paired.targets[1].results[0].fileId,scopedReport.id);
  assert.equal(paired.answerPlan.action,'answer_now',JSON.stringify(paired.answerPlan));
  assert.match(paired.primaryEvidence[1].citation,new RegExp(scopedReport.id));
  assert.match(paired.targets[1].results[0].text,/30일/);
  const editions=await identityMcp.callTool({name:'search_comparison_evidence',arguments:{
    ...pairedArgs,hints:[{fileId:backupPolicy.id},{filenameTerms:['교육플랫폼','보고서']}]}});
  assert.equal((editions.structuredContent as any).targets[1].identity.fileId,scopedReport.id);
  const scoped=await mcp.callTool({name:'search_comparison_evidence',arguments:pairedArgs});
  assert.ok(!JSON.stringify(scoped).includes(scopedReport.id));
  const initial=await identityMcp.callTool({name:'search_passages',arguments:{
    fileId:policy.id,question:'로그 보존 기간',limit:10}});
  assert.notEqual(initial.isError,true);
  assert.doesNotMatch(JSON.stringify(initial.structuredContent),/90 days/);
  const compared=await identityMcp.callTool({name:'search_comparison_evidence',arguments:{
    questions:['복구 기한','로그 보존 기간'],hints:[{fileId:recovery.id},{requiredTitle:'로그 정책',verification:'end'}],
    fields:[{label:'복구'},{label:'보존',aliases:['retention']},{label:'기간',aliases:['period']}],limit:2}});
  assert.notEqual(compared.isError,true);
  assert.deepEqual(compared.structuredContent?.expanded,[1]);
  assert.deepEqual(compared.structuredContent?.weakEvidence,[]);
  assert.deepEqual(compared.structuredContent?.missingEvidence,[]);
  assert.match(JSON.stringify(compared.structuredContent),/90 days/);
  assert.match(JSON.stringify(compared.structuredContent),/30분/);
  const plan=compared.structuredContent?.answerPlan as {verifiedEnds:{index:number;resultIndex:number}[]};
  assert.deepEqual(plan.verifiedEnds.map(item=>item.index),[1]);
  const tailResults=(compared.structuredContent?.targets as {results:{text:string;verifiedEnd?:boolean}[]}[])[1].results;
  assert.match(tailResults[plan.verifiedEnds[0].resultIndex].text,/90 days/);
  assert.equal(tailResults.filter(hit=>hit.verifiedEnd).length,1);
  // Also verify the vector path (no automatic expansion) and short source.
  const direct=await identityMcp.callTool({name:'search_comparison_evidence',arguments:{
    questions:['복구 기한','검수 기한'],hints:[{fileId:recovery.id,verification:'end'},{fileId:fileA.id}],
    fields:[{label:'기한'}]}});
  assert.deepEqual(direct.structuredContent?.answerPlan,{
    action:'answer_now',gaps:[],verifiedEnds:[{index:0,resultIndex:0}]});
  const fixtureBytes=(ext:string)=>execFileSync('python3',['-c',`import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 if sys.argv[1]=='xlsx':
  z.writestr('xl/workbook.xml','<workbook xmlns:r="rel"><sheets><sheet name="기능😀" r:id="s"/></sheets></workbook>')
  z.writestr('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>')
  z.writestr('xl/worksheets/sheet1.xml','<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>목록</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>메뉴</t></is></c><c r="B2" t="inlineStr"><is><t>사용자😀화면</t></is></c></row></sheetData></worksheet>')
 else:
  z.writestr('ppt/presentation.xml','<p xmlns:r="rel"><sldIdLst><sldId r:id="s1"/><sldId r:id="s2"/></sldIdLst></p>')
  z.writestr('ppt/_rels/presentation.xml.rels','<Relationships><Relationship Id="s1" Type="rel/slide" Target="slides/slide1.xml"/><Relationship Id="s2" Type="rel/slide" Target="slides/slide2.xml"/></Relationships>')
  z.writestr('ppt/slides/slide1.xml','<sld><cSld><spTree><p><t>납품 검수 일정</t></p></spTree></cSld></sld>')
  z.writestr('ppt/slides/slide2.xml','<sld><cSld><spTree><tbl><tr><tc><p><t>납품 검수 일정</t></p></tc><tc><p><t>D+20일</t></p></tc></tr></tbl></spTree></cSld></sld>')
sys.stdout.buffer.write(b.getvalue())`,ext]);
  const book=await createEntry({...storage,db},{id:legacy,space_id:1},rootA,'시범사업 기능 목록.xlsx',fixtureBytes('xlsx'));
  const slides=await createEntry({...storage,db},{id:legacy,space_id:1},rootA,'시범사업 일정.pptx',fixtureBytes('pptx'));
  while(await extractNext(db,async(key,id,tx)=>{
    const {s3,bucket}=await storage.resolveStorage(id,tx);
    return (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable;
  })) {}
  while(await indexNext(db,embeddings)) {}
  const grid={name:'search_passages',arguments:{question:'시범사업 엑셀 첫 번째 기능',officeFormat:'xlsx'}};
  const cells=await identityMcp.callTool(grid);
  assert.notEqual(cells.isError,true);
  const first=(cells.structuredContent!.results as any[])[0];
  assert.equal(first.fileId,book.id);
  const cell=first.cellCitations.find((x:any)=>x.address==='B2');
  assert.equal(cell.markdown,'[기능😀!B2]('+cell.previewUrl+')');
  const u=new URL(cell.previewUrl);
  assert.equal(u.searchParams.get('file'),book.id);
  const pos=Number(u.searchParams.get('offset'));
  assert.equal(Array.from(first.text).slice(pos,pos+Number(u.searchParams.get('length'))).join(''),'B2=사용자😀화면');
  const readBook=await identityMcp.callTool({name:'read_file_text',arguments:{fileId:book.id}});
  assert.ok(JSON.stringify(readBook.structuredContent).includes(cell.previewUrl));
  const slide=await identityMcp.callTool({name:'search_passages',arguments:{question:'납품 검수 일정',officeFormat:'pptx'}});
  const top=(slide.structuredContent!.results as any[])[0];
  assert.equal(top.fileId,slides.id);
  assert.equal(top.start,2);
  assert.deepEqual(top.tableRows[0].columns,['납품 검수 일정','D+20일']);
  assert.ok(!JSON.stringify(await mcp.callTool(grid)).includes(book.id));
  // Under the same low cosine score, English concept coverage must rescue
  // a relevant book but not a passage repeating a single synonym.
  const guide=await addPolicy('검색 실무 원서.txt','Evaluate retrieval and generation separately, with independent metrics.');
  const decoy=await addPolicy('검색 실무 목차.txt','Retrieval retriever retrieval.');
  while(await extractNext(db,async(key,id,tx)=>{
    const {s3,bucket}=await storage.resolveStorage(id,tx);
    return (await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}))).Body as Readable;
  })) {}
  const fixed:EmbeddingProvider={model:'text-embedding-3-small@1536',async embed(texts){
    return texts.map(text=>text==='검색 생성 분리 평가'?[1,0,...Array(1534).fill(0)]:[0.38,Math.sqrt(1-0.38**2),...Array(1534).fill(0)]);
  }};
  while(await indexNext(db,fixed)) {}
  const q='검색 생성 분리 평가';
  const {searchPassages}=await import('./evidence-search.js');
  const {comparisonConcepts}=await import('./comparison-concepts.js');
  const fetchCandidates=(concepts?:string[][])=>searchPassages(db,fixed,origin,1,
    {kind:'mcp',hash:createHash('sha256').update(legacyToken).digest('hex')},q,5,undefined,undefined,
    {candidateIds:[guide.id,decoy.id]},undefined,{concepts});
  assert.deepEqual((await fetchCandidates()).results,[]);
  const bilingual=await fetchCandidates(comparisonConcepts(q,[]));
  assert.deepEqual(bilingual.results.map(x=>x.fileId),[guide.id]);
  const blocks=compared.structuredContent?.citations as {targetIndex:number;resultIndex:number;markdown:string}[];
  const evidence=compared.structuredContent?.targets as {results:{previewUrl:string}[]}[];
  assert.equal(blocks.length,evidence.reduce((n,target)=>n+target.results.length,0));
  for(const block of blocks){
    const link=evidence[block.targetIndex].results[block.resultIndex].previewUrl;
    assert.ok(block.markdown.endsWith(']('+link+')'));
  }
});
