// A second real bucket in the disposable local object store, never production.
import {S3Client,CreateBucketCommand,HeadObjectCommand} from '@aws-sdk/client-s3';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
const [schema,owner,action,file]=process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.match(schema,/^bench_[a-f0-9]{32}$/);
for(const k of ['DATABASE_URL','S3_ENDPOINT'])assert.equal(new URL(process.env[k]).hostname,'127.0.0.1');
const db=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
const s3=new S3Client({endpoint:process.env.S3_ENDPOINT,region:'us-east-1',forcePathStyle:true,requestChecksumCalculation:'WHEN_REQUIRED',credentials:{accessKeyId:process.env.S3_ACCESS_KEY_ID,secretAccessKey:process.env.S3_SECRET_ACCESS_KEY}});
const bucket='second-'+schema.slice(6);
await db.connect();
try{
 if(action==='create'){
   await s3.send(new CreateBucketCommand({Bucket:bucket}));
   const root=randomUUID();
   await db.query("INSERT INTO object_storage(storage_id,display_name,owner_space_idntfr,connection_state) VALUES(91,'Second',1,'active')");
   await db.query("INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,artcl_nm,storage_id) VALUES ($1,1,'Second',91)",[root]);
   await db.query('INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete) VALUES($1,1,91,true,true,true,true)',[owner]);
   console.log(JSON.stringify({root,bucket}));
 }else if(action==='verify'){
   const {rows:[f]}=await db.query("SELECT storage_id,s3_objt_key FROM doc_artcl WHERE artcl_idntfr=$1",[file]);
   assert.equal(f.storage_id,91);
   await s3.send(new HeadObjectCommand({Bucket:bucket,Key:f.s3_objt_key}));
   await assert.rejects(s3.send(new HeadObjectCommand({Bucket:process.env.S3_BUCKET,Key:f.s3_objt_key})),e=>e.$metadata.httpStatusCode===404);
   await db.query('UPDATE object_storage SET writes_paused=true WHERE storage_id=91');
 }else if(action==='maintenance'){
   await db.query('UPDATE object_storage SET writes_paused=false WHERE storage_id=91');
   await db.query('UPDATE doc_artcl_txt SET srch_sctn_list=NULL,catalog_req_yn=true WHERE artcl_idntfr=$1',[file]);
   await db.query('INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) SELECT storage_id,s3_objt_key::text,now() FROM doc_artcl WHERE artcl_idntfr=$1 AND storage_id=91',[file]);
   await db.query('INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) VALUES(91,$1,now())',[randomUUID()]);
 }else if(action==='chapter'){
   const parts=[
     {unit:'chapter',start:1,end:1,chapterTitle:'암흑 물질',text:'암흑 물질'},
     {unit:'chapter',start:1,end:1,text:'은하를 관측해서 암흑 물질의 분포를 추정할 수 있습니다.'},
     {unit:'chapter',start:2,end:2,chapterTitle:'빅뱅',text:'빅뱅'}
   ];
   await db.query("UPDATE doc_artcl SET manual_doc_type='book' WHERE artcl_idntfr=$1",[file]);
   const {rowCount}=await db.query(`UPDATE doc_artcl_txt SET src_sctn_list=$2::jsonb,catalog_auto_yn=true,
     catalog_rev_no=NULL,catalog_req_yn=false,catalog_fail_rsn=NULL WHERE artcl_idntfr=$1`,[file,JSON.stringify(parts)]);
   assert.equal(rowCount,1);
 }else if(action==='isbn'){
   const parts=[{unit:'page',start:1,end:1,chapterTitle:'판권',documentTitle:'과학',
     text:'지은이: 홍길동\n출판사: 테스트\nPDF ISBN 978-0-306-40615-7'}];
   const cached={provider:'Open Library',isbn:'9780306406157',title:'과학',author:'홍길동',
     publisher:'테스트',subjects:[],url:'https://openlibrary.org/isbn/9780306406157'};
   await db.query("UPDATE catalog_isbn_setting SET enabled=true WHERE singleton");
   await db.query(`INSERT INTO catalog_isbn_lookup VALUES('Open Library',$1,$2,now()+interval '1 day')
     ON CONFLICT(provider,isbn) DO UPDATE SET record=excluded.record,expires_at=excluded.expires_at`,[cached.isbn,cached]);
   const {rowCount}=await db.query(`UPDATE doc_artcl_txt SET src_sctn_list=$2::jsonb,catalog_auto_yn=true,
     catalog_rev_no=NULL,catalog_req_yn=false,catalog_fail_rsn=NULL WHERE artcl_idntfr=$1`,[file,JSON.stringify(parts)]);
   assert.equal(rowCount,1);
 }else if(action==='personal'){
   const token='cibo_oauth_'+randomBytes(32).toString('base64url');
   const resource='http://127.0.0.1:3000/api/mcp';
   const digest=createHash('sha256').update(resource+'\n'+token).digest('hex');
   await db.query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,expry_dt,oauth_rsrc_url,oauth_clnt_id,service_scopes) VALUES ($1,NULL,'personal review',$2,now()+interval '5 minutes',$3,'cibo-chatgpt',ARRAY['storage:read'])",[owner,digest,resource]);
   console.log(JSON.stringify({token}));
 }else throw Error('invalid test');
}finally{await db.end();s3.destroy()}
