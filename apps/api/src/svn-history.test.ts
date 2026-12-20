import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvnHistory, svnAddress } from './svn-history.js';
import { isPublicSvnAddress } from './svn-transport.js';

const folder = svnAddress('https://svn.example.test/repo/branch');
const log = '<S:log-report xmlns:S="svn:" xmlns:D="DAV:">' +
  '<S:log-item><D:version-name>42</D:version-name><D:creator-displayname>reader</D:creator-displayname>' +
  '<S:date>2026-12-10T10:00:00.000000Z</S:date><D:comment>설계 &amp; 문서</D:comment></S:log-item></S:log-report>';

test('SVN requests the user-entered path, has fixed limits and parses revision metadata', async () => {
  const read = createSvnHistory(async (url, init) => {
    assert.equal(String(url), folder.href);
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from('reader:secret').toString('base64'));
    assert.match(String(init?.body), /<S:limit>(?:1|20)<\/S:limit><S:strict-node-history\/><S:path\/>/);
    assert.doesNotMatch(String(init?.body), /discover-changed-paths/);
    return new Response(log);
  });
  await read(folder, 'reader', 'secret', true);
  assert.deepEqual(await read(folder, 'reader', 'secret'), [{
    revision: '42', author: 'reader', date: '2026-12-10T10:00:00.000000Z', message: '설계 & 문서',
  }]);
});

test('SVN addresses reject credentials in URLs and ambiguous path separators', () => {
  for (const address of ['http://svn.example.test', 'file:///repo', 'https://user:p@svn.example.test/repo', 'https://svn.example.test/repo/%252f', 'https://svn.example.test/repo?x=y'])
    assert.throws(() => svnAddress(address));
});

test('personal SVN requests require a public address before opening a connection', async () => {
  const read = createSvnHistory();
  for (const value of ['127.0.0.1', '192.168.1.5', '172.16.1.5', '169.254.169.254', '100.64.0.1', '168.63.129.16', '::1', '::ffff:127.0.0.1', 'fd00::1', '2002::1']) {
    assert.equal(isPublicSvnAddress(value), false);
    const host = value.includes(':') ? '[' + value + ']' : value;
    await assert.rejects(read(svnAddress('https://' + host + '/svn'), 'reader', 'fixture'), { status: 422 });
  }
  assert.equal(isPublicSvnAddress('8.8.8.8'), true);
  assert.equal(isPublicSvnAddress('2606:4700:4700::1111'), true);
});

test('SVN bounds in-flight reads and rejects unsupported or oversized responses', async () => {
  const oversize = createSvnHistory(async () => new Response('x'.repeat(256 * 1024 + 1)));
  await assert.rejects(oversize(folder, 'reader', 'secret'), { status: 502 });
  const xmlWithDoctype = createSvnHistory(async () => new Response('<!DOCTYPE log>' + log));
  await assert.rejects(xmlWithDoctype(folder, 'reader', 'secret'), { status: 502 });
  const forbidden = createSvnHistory(async () => new Response(null, { status: 403 }));
  await assert.rejects(forbidden(folder, 'reader', 'secret'), { status: 422 });
  const empty = createSvnHistory(async (_url, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return new Response('<S:log-report xmlns:S="svn:"/>');
  });
  assert.deepEqual(await empty(folder, '', ''), []);

  let done!: () => void;
  const hold = new Promise<void>((resolve) => { done = resolve; });
  const limited = createSvnHistory(async () => { await hold; return new Response(log); });
  const running = [limited(folder, 'reader', 'secret'), limited(folder, 'reader', 'secret')];
  try { await assert.rejects(limited(folder, 'reader', 'secret'), { status: 429 }); }
  finally { done(); }
  await Promise.all(running);
});

import {directoryNames,directoryUrl} from './svn-directories.js';
test('SVN folder tree uses only direct DAV collections inside the selected path',()=>{
  const root=directoryUrl('https://svn.example.test/svn/project','docs');
  const row=(href:string,folder:boolean)=>`<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${folder?'<d:collection/>':''}</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const xml='<d:multistatus xmlns:d="DAV:">'+[row(root.pathname,true),row('guide/',true),row('x.txt',false),row('deep/nested/',true),row('../outside/',true),row('https://elsewhere.example/svn/project/docs/other/',true)].join('')+'</d:multistatus>';
  assert.deepEqual(directoryNames(xml,root),['guide']);
  assert.throws(()=>directoryUrl(root.href,'../outside'));
  assert.throws(()=>directoryNames('<!DOCTYPE doc>'+xml,root));
});

import {parseListing,svnPullSource} from './svn-pull-source.js';
import {planPull} from './svn-folder-pull.js';
test('pull refuses partial DAV listings and protects untracked, nested and locally edited content',()=>{
  const target=new URL('https://example.test/svn/docs/');
  const incomplete='<D:multistatus xmlns:D="DAV:"><D:response><D:href>/svn/docs/file.md</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response></D:multistatus>';
  assert.throws(()=>parseListing(incomplete,target));
  const remote=[{path:'nested',folder:true,etag:'',size:0},{path:'nested/a.md',folder:false,etag:'1',size:2},{path:'new.md',folder:false,etag:'2',size:2}];
  const local=[{path:'nested',id:'n',folder:true,revision:1,hash:null,nested:true},{path:'new.md',id:'f',folder:false,revision:1,hash:'local',nested:false}];
  assert.ok(planPull(remote,local,[],{create:true,update:true,delete:true}).every(change=>change.reason));
  assert.deepEqual(planPull([],local,[],{create:true,update:true,delete:true}),[]);
});

test('DAV traversal excludes dot entries by default and retains ordinary dotted filenames',()=>{
  const url=new URL('https://example.test/svn/');
  const row=(name:string,dir:boolean)=>`<D:response><D:href>/svn/${name}</D:href><D:propstat><D:prop><D:resourcetype>${dir?'<D:collection/>':''}</D:resourcetype><D:getetag>"r1"</D:getetag><D:getcontentlength>2</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const xml='<D:multistatus xmlns:D="DAV:">'+row('',true)+row('.env',false)+row('.config/',true)+row('note.v2.md',false)+'</D:multistatus>';
  assert.deepEqual([...parseListing(xml,url).keys()],['note.v2.md']);
  assert.deepEqual([...parseListing(xml,url,true).keys()],['.env','.config','note.v2.md']);
});

test('SVN pull compares DAV ETags with the actual GET header bytes for international paths',async()=>{
  const name='분석/문항 조회.xlsx';
  const etag='"26157//'+name+'"';
  const item={path:name,folder:false,etag,size:3};
  let header:string|null='W/'+Buffer.from(etag,'utf8').toString('latin1');
  const repo=svnPullSource('https://svn.example.test/repos/team','docs','','',async()=>new Response('abc',{headers:header?{etag:header}:{}}));
  assert.equal((await repo.read(item)).toString(),'abc');
  await assert.rejects(repo.read({...item,size:4}),/변경/);
  for(const different of [etag.replace('26157','26158'),etag.replace('문항','항목'),etag.normalize('NFD')]){
    header=Buffer.from(different,'utf8').toString('latin1');
    await assert.rejects(repo.read(item),/변경/);
  }
  header=null;
  await assert.rejects(repo.read(item),/변경/);
  header='"42//readme.md"';
  assert.equal((await repo.read({...item,etag:'W/'+header})).toString(),'abc');
});

test('SVN revision checks reuse unchanged children and invalidate on repository or revision change',async()=>{
  const base='https://svn.example.test/repo/';
  let rev=1,uuid='01234567-1234-4321-1234-123456789abc',calls:string[]=[];
  const repo=svnPullSource(base,'','','',async (url,init)=>{
    calls.push(url.pathname);
    assert.equal(init.method,'PROPFIND');
    const row=(name:string,isDir:boolean,version:number)=>
      '<D:response><D:href>'+url.pathname+name+'</D:href><D:propstat><D:prop><D:resourcetype>'+
      (isDir?'<D:collection/>':'')+'</D:resourcetype><D:version-name>'+version+'</D:version-name><S:repository-uuid>'+uuid+'</S:repository-uuid><D:getetag>v'+version+'</D:getetag><D:getcontentlength>3</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
    const version=url.pathname.endsWith('/b/')?1:rev;
    return new Response('<D:multistatus xmlns:D="DAV:" xmlns:S="http://subversion.tigris.org/xmlns/dav/">'+row('',true,version)+
      (url.pathname==='/repo/'?row('a/',true,rev)+row('b/',true,1):row('file',false,version))+'</D:multistatus>',{status:207});
  });
  const scan:import('./svn-pull-source.js').SvnScan={};
  const children=await repo.list(true,true,false,{shallow:true});
  assert.deepEqual(children.map(x=>x.path),['a','b']);
  assert.deepEqual(calls,['/repo/']);
  calls=[];
  const first=await repo.list(false,true,true,scan);
  assert.equal(calls.length,3);
  calls=[];scan.previous=scan.next;
  assert.deepEqual(await repo.list(false,true,true,scan),first);
  assert.deepEqual(calls,['/repo/']);
  calls=[];rev++;
  const next=await repo.list(false,true,true,scan);
  assert.deepEqual(calls,['/repo/','/repo/a/']);
  assert.equal(next.find(x=>x.path==='a/file')?.etag,'v2');
  calls=[];uuid='abcdefab-1234-4321-1234-123456789abc';
  await repo.list(false,true,true,scan);
  assert.equal(calls.length,3);
  calls=[];uuid='';
  await repo.list(false,true,true,scan);
  assert.equal(calls.length,3);
});
