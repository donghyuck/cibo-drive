import {SaxesParser} from 'saxes';
import {directoryUrl} from './svn-directories.js';
import {requestSvnHistory} from './svn-transport.js';
import {HttpError,nameOf} from './drive-db.js';

export type SourceItem={path:string;folder:boolean;etag:string;size:number};
export const maxFileBytes=16*1024*1024;
export const maxBatchBytes=48*1024*1024;

async function body(response:Response,limit:number){
  const reader=response.body?.getReader();
  if(!reader)throw new HttpError(502,'SVN 응답 본문이 없습니다.');
  const chunks:Uint8Array[]=[];let total=0;
  try{for(let item=await reader.read();!item.done;item=await reader.read()){
    total+=item.value.length;if(total>limit)throw new HttpError(413,'SVN 응답 크기 한도를 초과했습니다.');
    chunks.push(item.value);
  }}finally{await reader.cancel().catch(()=>{})}
  return Buffer.concat(chunks,total);
}

// Incomplete or ambiguous listings must never be interpreted as remote deletions.
export function hiddenPath(path:string) {
  return path.split('/').some(name=>name.startsWith('.'));
}

export function parseListing(xml:string,url:URL,includeHidden=false){
  const parser=new SaxesParser({xmlns:true}),tags:string[]=[];
  const items=new Map<string,Omit<SourceItem,'path'>>();
  let href='',status='',collection=false,etag='',size='',typed=false,self=false;
  let props:Omit<SourceItem,'path'>|undefined;
  const fail=()=>{throw new HttpError(502,'SVN 폴더 목록을 완전하게 확인할 수 없습니다.')};
  parser.on('doctype',fail);
  parser.on('opentag',t=>{
    tags.push(t.uri==='DAV:'?t.local:'?');
    const k=tags.join('/');
    if(tags.length>16||(tags.length===1&&k!=='multistatus'))fail();
    if(k==='multistatus/response'){href='';props=undefined}
    if(k==='multistatus/response/propstat'){status='';collection=false;etag='';size='';typed=false}
    if(k==='multistatus/response/propstat/prop/resourcetype')typed=true;
    if(k==='multistatus/response/propstat/prop/resourcetype/collection')collection=true;
  });
  function text(v:string){switch(tags.join('/')){
    case 'multistatus/response/href':href+=v;break;
    case 'multistatus/response/propstat/status':status+=v;break;
    case 'multistatus/response/propstat/prop/getetag':etag+=v;break;
    case 'multistatus/response/propstat/prop/getcontentlength':size+=v;break;
  }}
  parser.on('text',text);parser.on('cdata',text);
  parser.on('closetag',()=>{
    const k=tags.join('/');
    if(k==='multistatus/response/propstat'&&typed&&/^HTTP\/\S+ 2\d\d\b/.test(status.trim())){
      props={folder:collection,etag:collection?'':etag.trim(),size:collection?0:/^\d+$/.test(size.trim())?Number(size):NaN};
    }
    if(k==='multistatus/response'){
      if(!href.trim())throw new HttpError(502,'SVN 항목에 접근할 수 없습니다.');
      const u=new URL(href.trim(),url),base=decodeURIComponent(url.pathname).replace(/\/$/,''),path=decodeURIComponent(u.pathname).replace(/\/$/,'');
      if(u.origin!==url.origin||u.search||u.hash||/%2f|%5c/i.test(u.pathname))fail();
      if(path===base){if(!props?.folder)fail();self=true}
      else{
        if(!path.startsWith(base+'/'))fail();
        const name=path.slice(base.length+1);
        if(name.includes('/'))fail();
        if(includeHidden||!name.startsWith('.')){
          if(!props||(!props.folder&&(!props.etag||!Number.isSafeInteger(props.size))))throw new HttpError(502,'SVN 항목 정보를 확인할 수 없습니다.');
          if(nameOf(name)!==name||name.includes('%')||items.has(name))fail();
          items.set(name,props);
        }
      }
    }tags.pop();
  });
  parser.write(xml).close();if(!self)fail();return items;
}

function matchesListedEtag(header:string|null,listed:string) {
  if(!header || !listed)return false;
  const tag=header.replace(/^W\//,'');
  const expected=listed.replace(/^W\//,'');
  // Node exposes HTTP header octets as Latin-1; the DAV XML parser returns Unicode.
  const octets=Buffer.from(tag,'latin1');
  if(octets.equals(Buffer.from(expected,'utf8')))return true;
  // Preserve the original comparison for servers that send legacy single-byte tags.
  return tag===expected;
}

export function svnPullSource(address:string,root:string,username:string,password:string,request=requestSvnHistory){
  const signal=AbortSignal.timeout(90000);
  const headers:Record<string,string>=username?{Authorization:'Basic '+Buffer.from(username+':'+password).toString('base64')}:{};
  const target=(relative:string)=>directoryUrl(address,[root,relative].filter(Boolean).join('/'));
  return {
    async list(includeHidden=false,includeSubfolders=true){
      const queue=[''],result:SourceItem[]=[];
      for(let index=0;index<queue.length;index++){
        const parent=queue[index],url=target(parent);
        const response=await request(url,{method:'PROPFIND',signal,headers:{...headers,Depth:'1','Content-Type':'application/xml'},body:'<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/></D:prop></D:propfind>'});
        if(response.status!==207)throw new HttpError(422,'SVN 폴더의 읽기 권한과 경로를 확인하세요.');
        for(const [name,props] of parseListing((await body(response,2*1024*1024)).toString('utf8'),url,includeHidden)){
          if(props.folder&&!includeSubfolders)continue;
          const path=parent?parent+'/'+name:name;
          if(result.length>=1000||path.split('/').length>24)throw new HttpError(413,'더 작은 SVN 하위 폴더를 선택하세요 (최대 1,000개 항목).');
          result.push({path,...props});if(props.folder)queue.push(path);
        }
      }
      return result.sort((a,b)=>a.path.localeCompare(b.path));
    },
    async read(item:SourceItem){
      const url=target(item.path);url.pathname=url.pathname.slice(0,-1);
      const response=await request(url,{method:'GET',signal,headers,body:''});
      if(response.status!==200)throw new HttpError(422,'SVN 파일을 읽을 수 없습니다.');
      const data=await body(response,maxFileBytes);
      if(data.length!==item.size||!matchesListedEtag(response.headers.get('etag'),item.etag))throw new HttpError(409,'SVN 파일이 변경되었습니다. 다시 확인하세요.');
      return data;
    }
  };
}
