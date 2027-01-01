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
