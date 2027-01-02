import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import {sealSecret} from '../recovery/storage.mjs';

const [schema,owner,action]=process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
assert.match(schema,/^bench_[0-9a-f]{32}$/);
const db=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
await db.connect();
try{
  if(action==='revoke'){
    await db.query('UPDATE gitlab_project SET review_enabled=false WHERE connection_id IN (SELECT id FROM gitlab_connection WHERE account_id=$1)',[owner]);
  }else{
    const id=randomUUID(), origin='https://gitlab.example.invalid';
    const sealed=sealSecret({CIBO_STORAGE_MASTER_KEY:'63'.repeat(32)},JSON.stringify(['gitlab',owner,id,origin,'9']),'fixture-only');
    await db.query("INSERT INTO gitlab_connection(id,account_id,origin,user_id,username,sealed_token) VALUES ($1,$2,$3,9,'reader',$4)",[id,owner,origin,sealed]);
    const project=await db.query("INSERT INTO gitlab_project(connection_id,space_id,project_id,project_path,review_enabled) VALUES ($1,1,7,'team/atlas',true) RETURNING id",[id]);
    await db.query("WITH l AS (INSERT INTO drive_label(space_id,name,color,aliases) VALUES(1,'Project A','blue',ARRAY['scope-a']) RETURNING id) INSERT INTO gitlab_project_label(space_id,project,label) SELECT 1,$1,id FROM l",[project.rows[0].id]);
    console.log(project.rows[0].id,id);
  }
}finally{await db.end();}
