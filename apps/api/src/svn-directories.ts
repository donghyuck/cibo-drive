import { SaxesParser } from 'saxes';
import { HttpError } from './drive-db.js';
import { svnAddress } from './svn-history.js';
import { requestSvnHistory } from './svn-transport.js';

export function directoryUrl(base: string, path: string) {
  const url = svnAddress(base);
  const parts = path ? path.split('/') : [];
  if (path.length > 2048 || parts.some(s => !s || s === '.' || s === '..' || /[%\\/\x00-\x1f\x7f]/u.test(s)))
    throw new HttpError(400, '저장소 안의 폴더를 선택하세요.');
  url.pathname = url.pathname.replace(/\/?$/, '/') + parts.map(encodeURIComponent).join('/') + (parts.length ? '/' : '');
  return url;
}

export function directoryNames(xml: string, target: URL) {
  const parser = new SaxesParser({xmlns:true});
  const names = new Set<string>();
  const tags:string[] = [];
  let href='',status='',collection=false,valid=false,self=false;
  parser.on('doctype',()=>{throw Error('Unexpected document type')});
  parser.on('opentag',tag=>{
    tags.push(tag.uri==='DAV:'?tag.local:'');
    const scope=tags.join('/');
    if(tags.length>16 || (tags.length===1 && scope!=='multistatus'))throw Error('Invalid directory response');
    if(scope==='multistatus/response'){href='';valid=false}
    if(scope==='multistatus/response/propstat'){status='';collection=false}
    if(scope==='multistatus/response/propstat/prop/resourcetype/collection')collection=true;
  });
  parser.on('text',text=>{
    const scope=tags.join('/');
    if(scope==='multistatus/response/href')href+=text;
    if(scope==='multistatus/response/propstat/status')status+=text;
  });
  parser.on('closetag',()=>{
    const scope=tags.join('/');
    if(scope==='multistatus/response/propstat' && collection && /^HTTP\/\S+ 2\d\d\b/.test(status.trim()))valid=true;
    if(scope==='multistatus/response' && valid && href.trim()){
      const location=new URL(href.trim(),target);
      const base=decodeURIComponent(target.pathname).replace(/\/$/,'');
      const pathname=decodeURIComponent(location.pathname).replace(/\/$/,'');
      if(location.origin===target.origin && !location.search && !location.hash){
        if(pathname===base)self=true;
        else if(pathname.startsWith(base+'/')){
          const name=pathname.slice(base.length+1);
          if(name && !/[/\\%\x00-\x1f\x7f]/u.test(name))names.add(name);
        }
      }
    }
    tags.pop();
  });
  parser.write(xml).close();
  if(!self)throw new HttpError(422,'선택한 경로가 SVN 폴더인지 확인하세요.');
  return [...names].sort((a,b)=>a.localeCompare(b,'ko'));
}

let active=0;
export async function listSvnDirectories(base:string,path:string,username:string,password:string,verifyOnly=false) {
  const target=directoryUrl(base,path);
  if(active>=3)throw new HttpError(429,'SVN을 조회 중입니다. 잠시 후 다시 시도하세요.');
  active++;
  try{
    const response=await requestSvnHistory(target,{method:'PROPFIND',signal:AbortSignal.timeout(8000),
      headers:{Depth:verifyOnly?'0':'1','Content-Type':'application/xml; charset=utf-8',
        ...(username&&{Authorization:'Basic '+Buffer.from(username+':'+password).toString('base64')})},
      body:'<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>'});
    if(response.status!==207||!response.body)throw new HttpError(422,'저장된 SVN 계정으로 폴더를 읽을 수 없습니다.');
    const reader=response.body.getReader();const chunks:Uint8Array[]=[];let bytes=0;
    try{for(let item=await reader.read();!item.done;item=await reader.read()){
      bytes+=item.value.byteLength;
      if(bytes>2*1024*1024)throw new HttpError(422,'이 폴더의 항목이 너무 많습니다.');
      chunks.push(item.value);
    }}finally{await reader.cancel().catch(()=>{})}
    return directoryNames(Buffer.concat(chunks).toString('utf8'),target);
  }catch(error){
    if(error instanceof HttpError)throw error;
    throw new HttpError(502,'SVN 폴더를 읽지 못했습니다. 연결과 접근 권한을 확인하세요.');
  }finally{active--}
}
