import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {active,grant,size,copyFile,copyGroup,registerCopy} from './drive-copy.js';
import {sha256} from './drive-create.js';
import type {Settings} from './drive.js';

const owner={id:randomUUID(),space_id:10};
const point={drive:randomUUID(),root:'root',provider:'google' as const};
const data=Buffer.from('binary\0copy\n'.repeat(16384));
const item={...point,team:randomUUID(),personal:'destination',direction:'to_personal' as const};
test('temporary grants are scoped by account, team, root and revocable',()=>{
 grant(owner,point,'test',true);assert.ok(active(owner,point));
 assert.ok(!active({...owner,id:randomUUID()},point));
 assert.ok(!active({...owner,space_id:20},point));
 assert.ok(!active(owner,{...point,root:'other'}));
 grant(owner,point,'test',false);assert.ok(!active(owner,point));
});
test('copy limits and expired write access',async()=>{
 for(const n of [0,-1,8388609,null])assert.throws(()=>size(n));
 size(8388608);
 const s={db:{query:async()=>({rows:[]})}} as unknown as Settings;
 await assert.rejects(copyFile(s,owner,item,'expired'),/복사 권한/);
});
test('same-name confirmation binds file revision, contents and destination, no write on stale confirmation',async()=>{
 let revision='1',writes=0;
 const s={db:{query:async(sql:string)=>({rows:[sql.includes('drive_root_allowed')?{allowed:true}:{
   original_ok:true,storage_id:1,key:'k',size:data.length,name:'source.txt',hash:sha256(data)
 }]})},resolveStorage:()=>({bucket:'test',s3:{send:async()=>({ContentLength:data.length,Body:{transformToByteArray:async()=>data}})}})} as unknown as Settings;
 registerCopy(s,async()=>({
   list:async()=>({entries:[]}),mkdir:async()=>'',read:async()=>({name:'test',data}),
   save:async(name,bytes,check,replace)=>{
     assert.equal(name,'source.txt');assert.deepEqual(data,bytes);
     if(!replace('target',revision))return null;
     await check();writes++;revision='2';return {id:'target'};
   }
 }));
 const pending=await copyFile(s,owner,item);
 assert.ok('overwriteToken'in pending&&pending.overwriteToken);assert.equal(writes,0);
 const confirmed={...item,overwriteToken:pending.overwriteToken};
 await assert.rejects(copyFile(s,owner,{...confirmed,personal:'other'}));
 assert.equal((await copyFile(s,owner,confirmed)).copied,true);
 await assert.rejects(copyFile(s,owner,confirmed));assert.equal(writes,1);
 await assert.rejects(copyGroup(s,owner,{...item,direction:'to_team',items:['missing']}));
});
