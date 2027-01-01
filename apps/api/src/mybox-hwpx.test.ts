import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {hwpx} from './mybox-hwpx.js';

test('inspect and save HWPX without external tickets or replacing the source',async()=>{
  process.env.CIBO_EXTRACT_PYTHON ||= 'python3';
  const data=execFileSync('python3',['-c',`
import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 z.writestr('mimetype','application/hwp+zip')
 z.writestr('Contents/section0.xml','<sec><t>WAS</t></sec>')
 z.writestr('BinData/image',bytes(180000))
sys.stdout.buffer.write(b.getvalue())`]);
  let saved:Buffer|undefined;
  const box={
    pin:async()=>({stamp:'1',version:1}),
    bytes:async()=>({file:{name:'original.hwpx',parentId:'parent'},data}),
    create:async(_u:unknown,_d:string,_r:string,parent:string,name:string,body:Buffer,check:()=>Promise<void>)=>{
      await check();
      assert.equal(parent,'parent');
      assert.equal(name,'copy.hwpx');
      saved=body;
      return {created:true};
    }
  } as unknown as Parameters<typeof hwpx>[0];
  const actor={id:'test',space_id:1}, source={drive:'d',root:'r',item:'i'};
  const view=await hwpx(box,actor,source);
  const args={...source,revision:String(view.revision),name:'copy.hwpx',edits:[{id:0,before:'WAS',after:'WAS NAS'}]};
  const allow=async()=>{};
  await assert.rejects(hwpx(box,actor,{...args,revision:'stale'},allow));
  await assert.rejects(hwpx(box,actor,{...args,name:'original.hwpx'},allow));
  await assert.rejects(hwpx(box,actor,args,async()=>{throw Error('denied')}));
  assert.equal(saved,undefined);
  assert.equal((await hwpx(box,actor,args,allow)).created,true);
  assert.notDeepEqual(saved,data);
});
