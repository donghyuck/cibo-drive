import pg from 'pg';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {sealSecret} from '../recovery/storage.mjs';
import {compareGoogleSvn} from '../../apps/api/dist/google-svn-compare.js';
import {summarize} from '../../apps/api/dist/google-svn-review.js';
import {commitRequests} from '../../apps/api/dist/google-commit-request.js';

const [schema,owner,action]=process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.match(schema,/^bench_[a-f0-9]{32}$/);
assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
const db=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
await db.connect();
const digest=v=>createHash('sha256').update(v).digest('hex');
try{
  if(action==='revoke'){
    await db.query('UPDATE google_svn_binding SET mcp_review_label=NULL');
  }else{
    const drive=randomUUID(),svn=randomUUID(),bindingId=randomUUID(),mail=randomUUID();
    const resource='http://127.0.0.1:3000/api/mcp';
    const token='cibo_oauth_'+digest(randomUUID()).slice(0,43);
    const grant=(await db.query("UPDATE mcp_acs_tkn SET tkn_sha256=$1,oauth_rsrc_url=$2,oauth_clnt_id='cibo-codex',service_scopes=NULL WHERE acnt_idntfr=$3 AND doc_space_idntfr=1 RETURNING tkn_idntfr",[digest(resource+'\n'+token),resource,owner])).rows[0].tkn_idntfr;
    const address='robot@example.invalid';
    const secret=sealSecret({CIBO_STORAGE_MASTER_KEY:'63'.repeat(32)},JSON.stringify(['personal-mail',owner,mail,'naver',address]),'synthetic');
    await db.query("INSERT INTO personal_mail_connection(id,account_id,provider,address,sealed_password,mcp_enabled,send_enabled,chat_send_token_id) VALUES($1,$2,'naver',$3,$4,true,true,$5)",[mail,owner,address,secret,grant]);
    await db.query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name) VALUES($1,$2,'google','fixture','root','Pilot')",[drive,owner]);
    await db.query("INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,'https://svn.example.invalid','tester','fixture')",[svn,owner]);
    await db.query("INSERT INTO google_svn_binding(id,drive_id,root_id,folder_id,ancestors,svn_id,directory,mcp_review_label) VALUES($1,$2,'root','folder',ARRAY['root'],$3,'docs','Pilot')",[bindingId,drive,svn]);
    const snapshot={google:[{id:'f1',path:'Pilot.txt',folder:false,hash:digest('file'),size:4}],svn:[{path:'Existing.txt',folder:false,size:5,hash:digest('other')}],
      author:'tester',revision:'123',checkedAt:'2027-01-01T00:00:00.000Z',hasExclusions:false};
    const {rows}=await compareGoogleSvn(snapshot.google,snapshot.svn,[],async()=>Buffer.from('other'));
    const review={bindingId,checkedAt:snapshot.checkedAt,hasExclusions:false,...summarize(rows,{bindingId,focus:['PILOT']})};
    const engine={preview:async()=>({author:'tester',revision:'123',entries:[{action:'add',path:'Pilot.txt',folder:false}]})};
    const proposals=commitRequests('http://127.0.0.1:3000',engine,async()=>({account:owner,drive,root:'root',id:bindingId,label:'Pilot',directory:'docs'}),async()=>({}));
    const input={bindingId,fileIds:['f1'],message:'Example review'};
    const prepared=await proposals.prepare(token,owner,input);
    const approval=await proposals.requestApproval(token,owner,prepared.requestId);
    const details=await proposals.inspect(owner,prepared.requestId);
    const rejected=await proposals.decide(owner,prepared.requestId,'session','reject');
    console.log(JSON.stringify({mail,token,snapshot,review,input,prepared,approval,details,rejected}));
  }
}finally{await db.end();}
