// Substitute the IMAP client boundary only in this disposable Node test process.
// Feed the same RFC 822 message to Node's mailparser and the Rust loopback IMAP client.
import { ImapFlow } from 'imapflow';
import { randomUUID } from 'node:crypto';
import { sealSecret } from '../recovery/storage.mjs';
import assert from 'node:assert/strict';
import pg from 'pg';

export async function install(port) {
  assert.equal(process.env.CIBO_FIXTURE,'isolated');
  const data=await fetch('http://127.0.0.1:'+port+'/source',{redirect:'error'});
  assert(data.ok);
  const source=Buffer.from(await data.arrayBuffer());
  const envelope={subject:'Pilot',from:[{address:'sender@example.invalid'}],to:[{address:'reader@example.invalid'}]};
  const row={uid:3,size:source.length,envelope,source};
  Object.assign(ImapFlow.prototype,{
    async connect(){assert.equal(this.options.auth.user,'reader@example.invalid');assert.equal(this.options.auth.pass,'synthetic');},
    close(){},
    async list(){return [{path:'INBOX',flags:new Set()},{path:'Archive',flags:new Set(['\\Noselect'])}];},
    async getMailboxLock(folder,opts){assert.equal(folder,'INBOX');assert(opts.readOnly);this.mailbox={uidValidity:37n};return {release(){}};},
    async search(q){return q.text==='Pilot'?[3]:[];},
    async fetchAll(ids){return ids.includes(3)?[row]:[];},
    async fetchOne(uid){return uid===3?row:false;}
  });
}
if(process.argv[1]?.endsWith('/mailbox.mjs')){
  const [schema,account,action]=process.argv.slice(2);
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.match(schema,/^bench_[0-9a-f]{32}$/);
  assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
  const db=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c search_path='+schema});
  await db.connect();
  try{
    if(action==='revoke'){
      await db.query("UPDATE personal_mail_connection SET attachment_enabled=false WHERE account_id=$1",[account]);
    }else{
      const id=randomUUID(),address='reader@example.invalid';
      const sealed=sealSecret({CIBO_STORAGE_MASTER_KEY:'63'.repeat(32)},JSON.stringify(['personal-mail',account,id,'bizbee',address]),'synthetic');
      await db.query("INSERT INTO personal_mail_connection(id,account_id,provider,address,sealed_password,mcp_enabled,attachment_enabled,send_enabled) VALUES($1,$2,'bizbee',$3,$4,true,true,true)",[id,account,address,sealed]);
      console.log(id);
    }
  }finally{await db.end();}
}
