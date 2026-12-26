import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import pg from 'pg';
import { migrate } from './database.js';
import { objectStorage } from './object-storage.js';
import { createEntry, fileName } from './drive-create.js';
import { extractNext } from './document-text.js';
import { indexNext } from './embeddings.js';

test('Office and CSV originals enter extraction and produce vectors except encrypted workbooks',async t=>{
 const env=process.env;
 for(const url of [env.DATABASE_URL!,env.S3_ENDPOINT!])assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname));
 const schema='office_'+randomUUID().replaceAll('-','');
 const setup=new pg.Pool({connectionString:env.DATABASE_URL});
 await setup.query('CREATE SCHEMA '+schema);
 const db=new pg.Pool({connectionString:env.DATABASE_URL,options:'-c search_path='+schema});
 const storage=objectStorage(env,db);
 t.after(async()=>{
   for(const row of (await db.query('SELECT s3_objt_key FROM doc_artcl WHERE s3_objt_key IS NOT NULL')).rows)
     await storage.s3.send(new DeleteObjectCommand({Bucket:storage.bucket,Key:row.s3_objt_key}));
   storage.closeStorage();await db.end();await setup.query('DROP SCHEMA '+schema+' CASCADE');await setup.end();
 });
 await migrate(db);
 const {rows:[user]}=await db.query("INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('https://accounts.google.com','office','office@example.test','active','admin') RETURNING acnt_idntfr AS id,1 AS space_id");
 await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'editor')",[user.id]);
 const root=(await db.query('SELECT artcl_idntfr FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1')).rows[0].artcl_idntfr;
 const python=env.CIBO_EXTRACT_PYTHON||fileURLToPath(new URL('../extraction/.venv/bin/python',import.meta.url));
 for(const format of ['xlsx','xlsm','hwpx','csv','encrypted']){
   const data=execFileSync(python,['-c',`import io,sys,zipfile
f=sys.argv[1]
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 if f=='hwpx':
  z.writestr('Contents/section0.xml','<section><p><run><t>제안서</t></run></p></section>')
 else:
  z.writestr('xl/workbook.xml','<workbook xmlns:r="rel"><sheets><sheet name="비용" r:id="a"/></sheets></workbook>')
  z.writestr('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/></Relationships>')
  z.writestr('xl/worksheets/sheet1.xml','<worksheet><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>제안서</t></is></c></row></sheetData></worksheet>')
  if f=='xlsm':z.writestr('xl/vbaProject.bin','never-run')
sys.stdout.buffer.write('제안서,10'.encode('cp949') if f=='csv' else bytes.fromhex('d0cf11e0a1b11ae1')+'EncryptionInfo EncryptedPackage'.encode('utf-16le') if f=='encrypted' else b.getvalue())`,format]);
   const name=fileName(format==='encrypted'?'protected.xlsx':'test.'+format.toUpperCase());
   await createEntry({...storage,db},user,root,name,data);
 }
 const read=async(key:string)=>(await storage.s3.send(new GetObjectCommand({Bucket:storage.bucket,Key:key}))).Body as Readable;
 for(let i=0;i<5;i++)assert.equal(await extractNext(db,read),true);
 const vectors={model:'mock@2',embed:async(texts:string[])=>texts.map(text=>{assert.match(text,/제안서/);return [1,2]})};
 for(let i=0;i<4;i++)assert.equal(await indexNext(db,vectors),true);
 assert.equal(await indexNext(db,vectors),false);
 assert.equal((await db.query("SELECT * FROM doc_artcl_txt WHERE idx_stts_cd='ready'")).rowCount,4);
 assert.equal((await db.query("SELECT * FROM doc_artcl_txt WHERE fail_rsn='암호화된 문서입니다.'")).rowCount,1);
 assert.equal((await db.query("SELECT * FROM doc_sctn_idx")).rowCount,4);
});
