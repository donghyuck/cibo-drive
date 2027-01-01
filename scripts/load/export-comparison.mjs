// Regenerate after building @cibo/api. Export SQL and constant text patterns
// only. Neither Node nor this script runs in the Rust service.
import {compareDocuments} from '../../apps/api/dist/compare-documents.js';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const out=new URL('../../apps/rust-api/src/',import.meta.url);
const write=(name,data)=>writeFileSync(new URL(name,out),data);
let common;
for(const kind of ['mcp','web']){
  const db={query:async(sql,params)=>{
    assert.equal(params.length,25);
    const split=sql.indexOf('scoped AS MATERIALIZED');
    assert(split>0);
    write('book-'+kind+'.sql',sql.slice(0,split).trimEnd().split("\n").map(line=>line.trimEnd()).join("\n")+'\n');
    const query=sql.slice(split).trimEnd().split('\n').map(line=>line.trimEnd()).join('\n');
    if(common)assert.equal(common,query);
    common=query;
    write('book-patterns.json',JSON.stringify([params[18],params[20]])+'\n');
    return {rows:[{total:0,books:[]}]};}
  };
  await compareDocuments(db,{embed:async()=>[[1]],model:'unused'},'http://127.0.0.1',1,{kind,hash:'unused'},{question:'sample',limit:1,offset:0});
}
write('books.sql',common+'\n');
import {resolveComparisonTargets} from '../../apps/api/dist/comparison-support.js';
await resolveComparisonTargets({query:async({text,values})=>{
  assert.equal(values.length,3);
  assert.ok(text.includes('SELECT q.index AS idx'));
  const scoped=text.replace('WHERE f.s3_objt_key IS NOT NULL',"WHERE f.s3_objt_key IS NOT NULL AND drive_root_allowed($4,$1,f.storage_id,'read')");
  assert.notEqual(scoped,text);
  write('comparison-targets.sql',"SELECT to_jsonb(t) FROM (\n"+scoped.split('\n').map(s=>s.trimEnd()).join('\n')+"\n) t\n");
  return {rows:[]};
}},1,'unused',[{requiredTitle:'example'}]);
