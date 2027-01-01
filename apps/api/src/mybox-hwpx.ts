import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {HttpError} from './drive-db.js';
import {downloadTicket} from './mybox-transfer.js';
import type {mybox} from './mybox.js';

export const inspectBox=downloadTicket.extend({offset:z.number().int().min(0).max(1000000).optional()});
export const copyBox=downloadTicket.extend({
  revision:z.string().regex(/^[a-f0-9]{64}$/),
  name:z.string().trim().max(200).regex(/^[^/\\]+\.hwpx$/i),
  edits:z.array(z.object({id:z.number().int().nonnegative(),before:z.string().min(1).max(1000),after:z.string().max(1000).regex(/^[^\r\n]*$/)})).min(1).max(20)
});
const path=(name:string)=>fileURLToPath(new URL('../extraction/'+name,import.meta.url));
export function transformHwpx(data:Buffer, spec:object){
  return new Promise<Buffer>((resolve,reject)=>{
    const fail=()=>reject(new HttpError(422,'HWPX 형식과 수정 위치, 기존 문구를 확인하세요.'));
    const child=execFile(process.env.CIBO_EXTRACT_PYTHON||path('.venv/bin/python'),[path('hwpx_copy.py')],
      {encoding:'buffer',timeout:12000,maxBuffer:17*1024**2,env:{LANG:'C.UTF-8'}},
      (err,out)=>err?fail():resolve(out));
    child.stdin!.on('error',fail);
    child.stdin!.end(Buffer.concat([Buffer.from(JSON.stringify(spec)+'\n'),data]));
  });
}
type Box=ReturnType<typeof mybox>;
export async function hwpx(box:Box,actor:Parameters<Box['pin']>[0],args:z.infer<typeof inspectBox>|z.infer<typeof copyBox>,authorize?:()=>Promise<void>):Promise<Record<string,unknown>>{
  const {drive,root,item}=args;
  const pin=await box.pin(actor,{drive,root,item});
  const {data,file}=await box.bytes(actor,drive,root,item,true,pin);
  if(!/\.hwpx$/i.test(file.name))throw new HttpError(400,'HWPX 파일을 선택하세요.');
  const revision=createHash('sha256').update(data).digest('hex');
  if(!('edits' in args))return {name:file.name,revision,...JSON.parse((await transformHwpx(data,{offset:args.offset})).toString())};
  if(!authorize||args.revision!==revision||!file.parentId||file.name===args.name)throw new HttpError(409,'원본을 다시 확인하고 다른 이름을 선택하세요.');
  await authorize();
  const body=await transformHwpx(data,{edits:args.edits});
  const saved=await box.create(actor,drive,root,file.parentId,args.name,body,async()=>{
    await authorize();
    const latest=await box.pin(actor,{drive,root,item});
    if(latest.stamp!==pin.stamp||latest.version!==pin.version)throw new HttpError(409,'원본이 변경되었습니다.');
  },pin.version);
  return {...saved,changes:args.edits,sha256:createHash('sha256').update(body).digest('hex'),previewRegenerated:false};
}
