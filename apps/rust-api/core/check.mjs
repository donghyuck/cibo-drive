import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const {instance:{exports:w}}=await WebAssembly.instantiate(readFileSync('target/core.wasm'));
function input(text) {
  const bytes=Buffer.from(text);
  const ptr=w.reserve(bytes.length);
  new Uint8Array(w.memory.buffer,ptr,bytes.length).set(bytes);
}
const names=['documents:read','documents:write','documents:edit','documents:trash','mail:read','mail:draft','mail:send','repository:read','repository:write','storage:read','storage:write'];
for(let bits=0;bits<2048;bits++){
  input(names.filter((_,i)=>bits&(1<<i)).join(' '));
  const has=i=>!!(bits&(1<<i));
  const valid=has(0)&&(!(has(2)||has(3))||has(1))&&(!has(5)||has(4))&&(!has(6)||has(5))&&(!has(8)||(has(7)&&has(9)))&&(!has(10)||has(9));
  assert.equal(!!w.oauth_valid(),valid);
  assert.equal(w.missing(2047,bits),2047-bits);
}
for(const s of ['documents:read unknown','documents:read  mail:read','']) {
  input(s);
  assert.equal(w.oauth_valid(),0);
}
for(let bits=0;bits<256;bits++){
  const flags=Array.from({length:8},(_,i)=>(bits>>i)&1);
  const [a,b,c,d,e,f,g,h]=flags;
  assert.equal(!!w.mybox(...flags),!!(a&&b&&c&&(d||e)&&(!h||(g&&(d||f)))));
}
for(const [path,rule,folder,result] of [['a/가.xls','*.xls',0,1],['a/가.xls','/가.xls',0,0],['x','x/',0,0],['x','x/',1,1],['x/.git','',0,1],['a/b/c','/a/**/c',0,1]]){
  input(path+rule);
  assert.equal(w.ignored(Buffer.byteLength(path),folder),result);
}
assert.equal(w.editable(1,1,0),0);
assert.equal(w.editable(1,0,1),0);
assert.equal(w.grant(1,0,1),0);
assert.equal(w.credential(0,604800000),1);
assert.equal(w.credential(0,Infinity),0);
input('한😀'.repeat(249)+'\n\n'+'x'.repeat(300));
assert.equal(w.passage(0,0),500);
console.log('Rust core checks passed');
