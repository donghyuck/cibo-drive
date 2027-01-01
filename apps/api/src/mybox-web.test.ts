import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import express from 'express';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {sealSecret} from '../../../scripts/recovery/storage.mjs';
import type {Settings} from './drive.js';
import {mybox} from './mybox.js';

test('MYBOX web checks owner, root and If-Match before rename, explicit replacement and recoverable trash',async()=>{
  const env={CIBO_STORAGE_MASTER_KEY:randomBytes(32).toString('hex')};
  const owner=randomUUID(),id=randomUUID(),root='allowed';
  const row={id,account_id:owner,provider:'mybox',root_id:root,additional_roots:[],mybox_revision:7,mybox_grants:[],
    sealed_token:sealSecret(env,JSON.stringify(['personal-drive','mybox',owner,id]),'test')};
  const folder={resourceId:root,name:'Allowed',type:'folder',parentId:'top'};
  const file={resourceId:'test',name:'demo.xlsx',parentId:root,type:'file',size:4};
  const writes:string[]=[];
  const settings={serverEnv:env,db:{query:async(sql:string,args:string[])=>({rows:args[0]===owner&&args[1]===id?[row]:[]})},
   personalDriveFetch:async(url:string,init:RequestInit)=>{
    const path=new URL(url).pathname;
    if(init.method!=='GET')writes.push(init.method+' '+path);
    if(path.endsWith('/folders/allowed/resources'))return Response.json({resources:[file]});
    if(path.endsWith('/resources/allowed'))return Response.json(folder);
    if(path.endsWith('/resources/test'))return init.method==='DELETE'?new Response(null,{status:204}):Response.json(file);
    if(path.endsWith('/rename')){assert.equal(JSON.parse(String(init.body)).name,'new.xlsx');return Response.json({});}
    if(path.endsWith('/drive/files')){assert.equal(JSON.parse(String(init.body)).isOverwrite,true);return Response.json({uploadUrl:'https://up.naver.com/write'});}
    if(path==='/write')return new Response();
    throw new Error('Unexpected endpoint');
   }} as unknown as Settings;
  const app=express();
  app.use(express.json(),(_req,res,next)=>{res.locals.user={id:owner,space_id:null};next();},mybox(settings).router);
  app.use(((err,req,res,next)=>res.sendStatus(err.status??500)) as express.ErrorRequestHandler);
  const server=app.listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/'+id+'/';
    const listing=await (await fetch(url+'folder?root=allowed')).json();
    const version=listing.entries[0].trashVersion;
    assert.ok(version);
    const args='?root=allowed&item=test';
    const del=(query:string,v=version)=>fetch(url+'file'+query,{method:'DELETE',headers:{'If-Match':v}});
    assert.equal((await del(args,'stale')).status,409);
    assert.equal((await del('?root=other&item=test')).status,404);
    assert.equal((await del('?root=allowed&item=allowed')).status,400);
    assert.equal(writes.length,0);
    assert.equal((await fetch(url+'file-change'+args,{method:'POST',headers:{'Content-Type':'application/json','If-Match':version},body:JSON.stringify({name:'new.xlsx'})})).status,200);
    const replace=(name:string)=>fetch(url+'replace'+args+'&name='+name,{method:'POST',headers:{'Content-Type':'application/octet-stream','If-Match':version},body:Buffer.from('demo')});
    assert.equal((await replace('wrong.xlsx')).status,400);
    assert.equal((await replace(file.name)).status,200);
    assert.equal((await del(args)).status,200);
    assert.deepEqual(writes,['POST /v1/drive/resources/test/rename','POST /v1/drive/files','POST /write','DELETE /v1/drive/resources/test']);
  }finally{server.close();}
});
