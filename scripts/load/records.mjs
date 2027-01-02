import pg from 'pg';
import assert from 'node:assert/strict';
const [schema,file,user]=process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
assert.match(schema,/^bench_[0-9a-f]{32}$/);
const db=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
await db.connect();
try {
  if(process.argv[5]==='enable-write'){
    await db.query("UPDATE mcp_acs_tkn SET wrt_aprv_yn=true WHERE acnt_idntfr=$1",[user]);
    await db.query("INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete) SELECT artcl_idntfr,doc_space_idntfr,'work',true,true,true FROM doc_artcl WHERE artcl_idntfr=$1 ON CONFLICT (folder_id) DO UPDATE SET mode='work',allow_create=true",[file]);
  }else if(process.argv[5]==='rename-job'){
    await db.query('BEGIN');
    const {space,parent}=(await db.query('SELECT doc_space_idntfr AS space,up_artcl_idntfr AS parent FROM doc_artcl WHERE artcl_idntfr=$1',[file])).rows[0];
    await db.query("INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete) VALUES($1,$2,'work',true,true,true) ON CONFLICT (folder_id) DO UPDATE SET mode='work',allow_update=true",[parent,space]);
    const job=(await db.query("INSERT INTO ai_job(space_id,actor,client_name,title,active_until,explicit_job) VALUES ($1,$2,'fixture','rename',now()+interval '1 hour',true) RETURNING id",[space,user])).rows[0].id;
    await db.query("SELECT set_config('cibo.ai_job',$1,true)",[job]);
    for(const name of ['intermediate.txt','rename-test.txt'])await db.query('UPDATE doc_artcl SET artcl_nm=$1 WHERE artcl_idntfr=$2',[name,file]);
    const events=(await db.query('SELECT id FROM ai_event WHERE job_id=$1 ORDER BY created_at DESC',[job])).rows.map(e=>e.id);
    await db.query('COMMIT');
    console.log(JSON.stringify({job,events}));
  }else if(process.argv[5]==='checkpoint'){
    const segments=Array.from({length:17},(_,i)=>({text:'April '+i,unit:'line',start:i+1,end:i+1,offset:0,segment:i}));
    await db.query("UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$1,srch_sctn_list=$1 WHERE artcl_idntfr=$2",[JSON.stringify(segments),file]);
    await db.query("INSERT INTO doc_sctn_idx VALUES($1,0,ARRAY[1,0,0]::real[])",[file]);
    await db.query("UPDATE doc_artcl_txt SET idx_stts_cd='pending',idx_mdl_nm='fixture@3' WHERE artcl_idntfr=$1",[file]);
  }else if(process.argv[5]==='check-index'){
    const rows=(await db.query("SELECT sctn_sn,emb_vctr FROM doc_sctn_idx JOIN doc_artcl_txt USING(artcl_idntfr) WHERE artcl_idntfr=$1 AND idx_stts_cd='ready' ORDER BY sctn_sn",[file])).rows;
    assert.equal(rows.length,17);
    rows.forEach((r,i)=>assert.deepEqual(r.emb_vctr,i===0?[1,0,0]:[0,1,0]));
    console.log('INDEX RESUME MATCH retained checkpoint and 16 new vectors');
  }else if(process.argv[5]==='conflict'){
    const {createHash,randomUUID}=await import("node:crypto");
    const draft=Buffer.from("chosen");
    const data={revision:3,count:1,code:'CONTENT_CONFLICT',previews:[{key:'line:1:1',simple:true,base:'older',team:'newer',draft:'chosen'}]};
    const token=(await db.query("UPDATE mcp_acs_tkn SET wrt_aprv_yn=true,edit_aprv_yn=true,original_read_yn=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=1 RETURNING tkn_idntfr",[user])).rows[0].tkn_idntfr;
    const job=(await db.query("INSERT INTO ai_job(space_id,actor,client_name,title,active_until,explicit_job) VALUES(1,$1,'fixture','conflict',now()+interval '1 hour',true) RETURNING id",[user])).rows[0].id;
    const id=randomUUID();
    const result=await db.query("INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256,repl_artcl_idntfr,prev_ver_no,storage_id,write_generation,base_sha256,job_id,conflict,conflict_bytes,conflict_id) SELECT $2,$3,d.up_artcl_idntfr,d.artcl_nm,$4,$5,d.artcl_idntfr,2,1,s.write_generation,b.file_sha256,$6,$7,$8,$9 FROM doc_artcl d JOIN doc_artcl_ver b ON b.artcl_idntfr=d.artcl_idntfr AND b.cn_ver_no=2 JOIN object_storage s ON s.storage_id=d.storage_id WHERE d.artcl_idntfr=$1 AND d.cn_ver_no=3",[file,createHash("sha256").update(id).digest("hex"),token,draft.length,createHash("sha256").update(draft).digest("hex"),job,data,draft,id]);
    assert.equal(result.rowCount,1);
    console.log(id);
  }else if(process.argv[5]==='history'){
    await db.query('BEGIN');
    const prior = (await db.query("SELECT * FROM doc_artcl WHERE artcl_idntfr=$1 AND storage_id=1 AND cn_ver_no=0 FOR UPDATE",[user])).rows[0];
    assert.ok(prior);
    await db.query("DELETE FROM doc_artcl WHERE artcl_idntfr=$1",[user]);
    await db.query("INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,storage_id,s3_objt_key,file_sz,file_sha256,creatr_acnt_idntfr,reg_dt) VALUES($1,0,1,$2,$3,$4,$5,now())",[file,prior.s3_objt_key,prior.file_sz,prior.file_sha256,prior.creatr_acnt_idntfr]);
    assert.equal((await db.query("UPDATE doc_artcl SET cn_ver_no=1 WHERE artcl_idntfr=$1",[file])).rowCount,1);
    await db.query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.replace',$2)",[prior.creatr_acnt_idntfr,file]);
    await db.query('COMMIT');
  }else if(process.argv[5]==='membership'){
    const result=await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,trash_purge_yn,root_acl_enabled,default_yn) SELECT acnt_idntfr,1,'admin',true,false,true FROM user_acnt WHERE oidc_subject='admin' AND role_cd='admin' RETURNING acnt_idntfr");
    assert.equal(result.rowCount,1);
    await db.query("UPDATE lgn_ssn SET active_space_idntfr=1 WHERE acnt_idntfr=$1",[result.rows[0].acnt_idntfr]);
  }else if(process.argv[5]==='catalog'){
    const catalog={keywords:['Pilot'],keywordKeys:['pilot'],keywordAliases:['alias'],browseTopics:['Pilot topic'],topics:['Related topic']};
    await db.query('UPDATE doc_artcl_txt t SET catalog_rev_no=f.cn_ver_no,catalog_json=$1 FROM doc_artcl f WHERE t.artcl_idntfr=f.artcl_idntfr AND f.artcl_idntfr=$2',[JSON.stringify(catalog),file]);
  }else{
  const segments=['프로젝트 시작일은 1월 5일입니다.','The project ends in April.'].map((text,i)=>({text,unit:'line',start:i+1,end:i+1}));
  assert.equal((await db.query("UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$1 WHERE artcl_idntfr=$2",[JSON.stringify(segments),file])).rowCount,1);
  if(process.argv[5]!=='second') await db.query("WITH l AS (INSERT INTO drive_label(space_id,name,color,aliases) VALUES(1,'Atlas','blue',ARRAY['pilot']) RETURNING id) INSERT INTO team_item_label(item_id,label_id,space_id) SELECT $1,id,1 FROM l",[file]);
  if (['index','second'].includes(process.argv[5])){
    const passages=segments.map((entry,segment)=>({...entry,segment,offset:0}));
    await db.query("UPDATE doc_artcl_txt SET srch_sctn_list=$1 WHERE artcl_idntfr=$2",[JSON.stringify(passages),file]);
    // Changing passages invalidates the previous index via a BEFORE UPDATE trigger.
    await db.query("INSERT INTO doc_sctn_idx VALUES ($1,0,ARRAY[1,0,0]::real[]),($1,1,ARRAY[0,1,0]::real[])",[file]);
    assert.equal((await db.query("UPDATE doc_artcl_txt SET idx_stts_cd='ready',idx_mdl_nm='fixture@3' WHERE artcl_idntfr=$1 RETURNING idx_stts_cd",[file])).rows[0].idx_stts_cd,'ready');
  }
  if(process.argv[5]!=='second') await db.query("INSERT INTO personal_mail_connection(account_id,provider,address,sealed_password,mcp_enabled,send_enabled) VALUES ($1,'naver','demo@example.invalid','fixture',true,true),($1,'bizbee','hidden@example.invalid','fixture',false,false)",[user]);
  if(process.argv[5]!=='second') await db.query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name,reauth_required) VALUES (gen_random_uuid(),$1,'google','fixture','demo','자료',true),(gen_random_uuid(),$1,'onedrive','fixture',null,null,false)",[user]);
  }
}finally{await db.end();}
