import { OAuthToolServer } from './oauth-tools.js';
import express from 'express';
import {randomBytes,randomInt,createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {z} from 'zod';
import {authorization,oauthChallenge} from './mcp-oauth.js';
import {mailAccount,mailRead,mailSearch} from './personal-mail.js';
import {browseBox,readBox} from './mybox.js';
import {readInput} from './gitlab.js';
import {prepareInput} from './google-commit-request.js';
import {reviewInput} from './google-svn-review.js';
import {registerServiceConsent} from './service-consent.js';
import {draftInput,deliver,smtpEndpoint} from './mail-outbox.js';

import {PutObjectCommand,GetObjectCommand,DeleteObjectCommand} from '@aws-sdk/client-s3';
import {createCipheriv,createDecipheriv} from 'node:crypto';
import type {StorageTarget} from './object-storage.js';

type Sample={name:string,text:string,remove?:()=>Promise<void>};
type DemoStore=(text:string)=>Promise<{text:string,remove:()=>Promise<void>}>;

// No caller-supplied bucket, key, prefix or listing operation.
export function atlasStore(resolve:()=>Promise<StorageTarget>):DemoStore {
  return async text=>{
    const {s3,bucket:Bucket}=await resolve();
    const Key='reviewer/atlas/'+randomUUID()+'/sample.bin';
    const secret=randomBytes(32),iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',secret,iv);
    const Body=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
    const tag=cipher.getAuthTag();
    const options=()=>({abortSignal:AbortSignal.timeout(10000)});
    const {VersionId}=await s3.send(new PutObjectCommand({Bucket,Key,Body,ContentType:'application/octet-stream'}),options());
    const target={Bucket,Key,VersionId};
    const remove=async()=>{
      await s3.send(new DeleteObjectCommand(target),options());
    };
    try{
      const result=await s3.send(new GetObjectCommand({...target,Range:'bytes=0-'+Body.length}),options());
      const bytes=await result.Body?.transformToByteArray();
      if(!bytes||bytes.length!==Body.length)throw Error('Incomplete sample');
      const decipher=createDecipheriv('aes-256-gcm',secret,iv);
      decipher.setAuthTag(tag);
      const loaded=Buffer.concat([decipher.update(bytes),decipher.final()]).toString('utf8');
      if(loaded!==text)throw Error('Sample mismatch');
      return {text:loaded,remove};
    }catch(error){await remove();throw error}
    finally{secret.fill(0)}
  };
}
async function discard(sample:Sample,attempt=0):Promise<void>{
  try{await sample.remove?.()}catch{
    if(attempt<3)setTimeout(()=>void discard(sample,attempt+1),30000).unref();
    else console.warn('Atlas sample cleanup failed');
  }
}

const reviewerAddress='mcp-review@theaicompany.org';
const id=()=> 'demo_'+randomBytes(32).toString('base64url');
const hash=(s:string)=>createHash('sha256').update(s).digest('base64url');
const demoScopes=new Set(['documents:read','mail:read','mail:draft','mail:send','repository:read','repository:write','storage:read']);
const sameScopes=(value:unknown,expected:string)=>typeof value==='string'&&
  value.split(' ').sort().join(' ')===expected.split(' ').sort().join(' ');
const atlas=['Atlas initial plan: Pilot starts 15 March 2027. Duration: two weeks.',
  'Atlas revised plan: Pilot starts 15 March 2027. Duration: three weeks.'];
type Sender=(address:string,code:string)=>Promise<void>;
export function reviewSender(connected?:()=>Promise<{user:string,pass:string}>,transport:typeof deliver=deliver):Sender{
 return async(address,code)=>{
  if(address!==reviewerAddress||!/^\d{8}$/.test(code))throw Error();
  const {CIBO_REVIEW_USER:user,CIBO_REVIEW_PASSWORD:pass,CIBO_REVIEW_HOST:host,CIBO_REVIEW_PORT:port}=process.env;
  const dedicated=Boolean(user||pass||host||port);
  const cfg=smtpEndpoint('bizbee',dedicated?{CIBO_BIZBEE_SMTP_HOST:host,CIBO_BIZBEE_SMTP_PORT:port}:process.env);
  const auth=dedicated?{user,pass}:await connected?.();
  if(!cfg||!auth?.user||!auth.pass) throw Error();
  const result=await transport({...cfg,auth:{user:auth.user,pass:auth.pass}},{
    mail:{from:auth.user,to:[address],cc:[],bcc:[],subject:'Cibo Drive demo verification',text:'Your demo code is '+code+'. Expires in 5 minutes.'},
    messageId:'<'+id()+'@'+new URL('https://'+cfg.host).hostname+'>',attachments:[],disableFileAccess:true,disableUrlAccess:true});
  if(result.accepted.length!==1) throw Error();
 };
}

// Deliberately no production database, storage, account or mailbox handles.
export function reviewer(origin:string,deliverCode:Sender=reviewSender(), verifier=process.env.CIBO_ATLAS_VERIFIER??'',store?:DemoStore,shared:()=>Promise<{id:string,name:string,text:string}[]>=async()=>[]){
  const r=express.Router(), form=express.urlencoded({extended:false,limit:'8kb'});
  type Auth=ReturnType<typeof authorization>;
  type Action={kind:'mail'|'svn',preview:string,state:'pending'|'simulated'|'declined',until:number};
  type Grant={uploading?:boolean,files?:Map<string,Sample>,actions?:Map<string,Action>,until:number,scope:string,auth?:Auth,session?:string,clientId?:Auth["client_id"]};
  const grants=new Map<string,Grant>();
  const put=(seconds:number,scope='',auth?:Auth,session?:string,clientId=auth?.client_id)=>{
    const key=id();
    grants.set(hash(key),{until:Date.now()+seconds*1000,scope,auth,session,clientId});
    return key;
  };
  const clearFiles=async(g:Grant)=>{
    const files=Array.from(g.files?.values()??[]);
    g.files?.clear();
    await Promise.all(files.map(f=>discard(f)));
  };
  const get=(key:string)=>{
    const g=grants.get(hash(key));
    if(g&&g.until>Date.now())return g;
  };
  let challenge:{digest:string,expires:number,tries:number,browser:string}|undefined;
  let last=0;
  const attempts:number[]=[];
  const cookie='__Host-cibo-review';
  const read=(req:express.Request)=>req.headers.cookie?.split('; ').find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1)??'';
  // The opaque cookie can route an expired demo back to login for one extra
  // hour. It never extends the server-side session or authorizes a call.
  const set=(res:express.Response,value:string)=>res.cookie(cookie,value,{secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:7200000});
  const page=(body:string,title='Atlas demo')=>`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Cibo Drive</title>
<style>
*{box-sizing:border-box}
:root{color-scheme:light;--card:#fff;--ink:#172129;--muted:#475962;--line:#d5dee0;--accent:#006575;--wash:#e6f7f7;--veil:#edf3f5aa;--alert:#a32620}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--card:#1e1e21;--ink:#f6f8fa;--muted:#c0cbcf;--line:#424448;--accent:#76e3ee;--wash:#19383d;--veil:#101217b8;--alert:#ffaaa2}}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px 14px;background:linear-gradient(var(--veil),var(--veil)),url(/login-ink-city.webp) center/cover fixed,#919ca2;color:var(--ink);font:15px/1.55 system-ui,sans-serif}
main{width:min(100%,460px);min-width:0;padding:clamp(22px,5vw,36px);border:1px solid var(--line);background:var(--card);border-radius:24px;box-shadow:0 20px 70px #0003;overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:10px;font-size:17px;letter-spacing:-.03em}
img{border-radius:11px}small{margin-left:auto;border-radius:20px;padding:4px 10px;background:var(--wash);color:var(--accent);font-size:12px;font-weight:650;letter-spacing:0}
h1{margin:26px 0 8px;font-size:25px;letter-spacing:-.04em;line-height:1.25}
p{margin:0 0 20px;color:var(--muted)}label{font-size:14px;font-weight:600}
input,button{display:block;width:100%;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;font-size:16px;border-radius:12px;margin-top:8px;padding:12px}
input[name=code]{text-align:center;letter-spacing:.32em}button{margin-top:16px;cursor:pointer;background:#39bfcb;color:#08252a;font-weight:650;border:0}
button:hover{filter:brightness(.94)}button[name]{background:var(--card);border:1px solid var(--line);color:var(--ink);margin-top:8px}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
footer{margin-top:24px;border-top:1px solid var(--line);padding-top:16px;color:var(--muted);font-size:13px}
ul{padding:0;list-style:none}li{padding:5px 10px;font:14px/1.6 monospace;background:var(--wash);color:var(--accent)}
a{color:var(--accent)}[role=alert]{color:var(--alert)}
</style><main><header><img src="/icon.png" width="38" height="38" alt=""><strong>Cibo Drive</strong><small>Atlas demo</small></header>
<h1>${title}</h1>${body}<footer>Atlas uses sample data. Drafts and decisions stay in this session for up to 30 minutes. No email or repository changes leave the demo. <a href="/privacy">Privacy</a></footer></main></html>`;
  const problem=(res:express.Response,status:number,message:string)=>res.status(status).send(page(
    '<p role="alert">'+message+'</p><a href="/api/oauth/reviewer">Return to sign in</a>','Unable to continue'));
  const codePage=(error='')=>page('<p>Enter the eight digits sent to the review mailbox. The code expires in five minutes.</p>'+
    (error?'<p role="alert">'+error+'</p>':'')+
    '<form method=post action="/api/oauth/reviewer/verify"><label>Verification code<input name=code inputmode=numeric maxlength=8 pattern="[0-9]{8}" autocomplete=one-time-code required></label><button>Verify code</button></form><br><a href="/api/oauth/reviewer">Request another code</a>','Check your email');
  r.use('/oauth',(req,res,next)=>{
    for(const [k,g] of grants)if(g.until<=Date.now()){grants.delete(k);void clearFiles(g);}
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    next();
  });
  r.use('/oauth/reviewer',(req,res,next)=>{
    // Preserve Origin on browser form POSTs without disclosing URL paths or query strings.
    res.set('Referrer-Policy','strict-origin');
    res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if(req.method==='POST'&&req.headers.origin!==origin)return res.sendStatus(403);
    next();
  });
  const teamFiles=(session:Grant)=>session.files??=new Map<string,Sample>();
  const workspace=async(res:express.Response,session:Grant)=>{
    const files=teamFiles(session);
    const library=await shared().catch(()=>null);
    if(session.until<=Date.now())return problem(res,401,'Session expired.');
    const minutes=Math.ceil((session.until-Date.now())/60000);
    res.send(page(`<p>Signed in to Atlas · ${minutes} min left. Connect Cibo Drive from ChatGPT in this browser. Approve only the Atlas demo.</p>
      <h2>Atlas team drive</h2>
      <h3>Shared by the administrator</h3>
      ${library?'<ul>'+library.map(f=>'<li><a href="/api/oauth/reviewer/shared/'+f.id+'">'+escape(f.name)+'</a></li>').join('')+'</ul>':'<p>Shared files are temporarily unavailable.</p>'}
      <p>Only this session can see your uploads. Use fictional data only. Files are temporary and unavailable after sign-out, expiry or server restart.</p>
      <ul>${atlas.map((_,i)=>'<li><a href="/api/reviewer/atlas/'+i+'">Atlas '+(i?'revised':'initial')+' plan</a></li>').join('')}
      ${Array.from(files,([key,file])=>'<li><a href="/api/oauth/reviewer/files/'+key+'">'+escape(file.name)+'</a></li>').join('')}</ul>
      <form method="post" enctype="multipart/form-data" action="/api/oauth/reviewer/files">
      <label>Sample text file · UTF-8, up to 16 KB (${files.size}/5)<input type="file" name="file" accept=".txt" required></label>
      <button ${files.size>=5?'disabled':''}>Upload to Atlas</button></form>
      <p>In ChatGPT, ask Cibo Drive to find a phrase from the file.</p>
      <form method=post action="/api/oauth/reviewer/logout"><button name="exit">Exit demo</button></form>`,'Reviewer workspace'));
  };
  const signedIn=(res:express.Response)=>{
    const key=put(3600,'session');
    set(res,key);
    return workspace(res,get(key)!);
  };
  const failures=new Map<string,number[]>();
  const loginForm=(resume='')=>'<form method=post action="/api/oauth/reviewer/sign-in">'+(resume?'<input type=hidden name=resume value="'+resume+'">':'')+'<label>Username<input name=username autocomplete=username required></label><label>Password<input name=password type=password autocomplete=current-password required></label><button>Sign in to Atlas</button></form>';
  r.get('/oauth/reviewer',(req,res)=>{
    const session=get(read(req));
    if(session?.scope==='session')return workspace(res,session);
    return res.send(page(
    '<p>Use the demo credentials supplied in Review information.</p>'+loginForm()+'<br><details><summary>Use an email code instead</summary><form method=post action="/api/oauth/reviewer"><label>Review email<input type=email name=email required></label><button>Send verification code</button></form></details>','Reviewer sign-in'));});
  r.post('/oauth/reviewer/sign-in',form,(req,res)=>{
    const now=Date.now(),key=hash(req.ip??'unknown');
    for(const [k,t] of failures)if(t[t.length-1]<=now-60000)failures.delete(k);
    const recent=(failures.get(key)??[]).filter(t=>t>now-60000);
    if(recent.length>=15||failures.size>1000)return problem(res,429,'Wait one minute before retrying.');
    const password=req.body?.password;
    if(req.body?.username!=='atlas-review'||typeof password!=='string'||password.length<32||
      !/^[0-9a-f]{64}$/.test(verifier)||!timingSafeEqual(Buffer.from(verifier,'hex'),createHash('sha256').update(password).digest())){
      failures.set(key,[...recent,now]);
      return problem(res,403,'Check the demo username and password.');
    }
    failures.delete(key);
    if(req.body.resume!==undefined){
      const key=String(req.body.resume);
      const pending=get(key);
      if(!pending?.auth || pending.session!=='resume:'+hash(read(req)))
        return problem(res,403,'This sign-in request expired. Reconnect from ChatGPT.');
      grants.delete(hash(key));
      const session=put(3600,'session');
      set(res,session);
      return showConsent(res,pending.auth,session);
    }
    return signedIn(res);
  });
  const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  r.get('/oauth/reviewer/shared/:id',async(req,res)=>{
    if(get(read(req))?.scope!=='session')return res.sendStatus(404);
    const file=(await shared()).find(f=>f.id===req.params.id);
    if(!file||get(read(req))?.scope!=='session')return res.sendStatus(404);
    res.send(page('<pre style="white-space:pre-wrap">'+escape(file.text)+'</pre><a href="/api/oauth/reviewer">Back to team drive</a>',escape(file.name)));
  });
  r.get('/oauth/reviewer/files/:id',(req,res)=>{
    const file=get(read(req))?.files?.get(req.params.id);
    if(!file)return res.sendStatus(404);
    res.send(page('<pre style="white-space:pre-wrap">'+escape(file.text)+'</pre><a href="/api/oauth/reviewer">Back to team drive</a>',escape(file.name)));
  });
  r.post('/oauth/reviewer/files',express.raw({type:'multipart/form-data',limit:'20kb',inflate:false}),async(req,res)=>{
    const session=get(read(req));
    if(session?.scope!=='session')return res.sendStatus(401);
    if(!Buffer.isBuffer(req.body))return res.sendStatus(415);
    let name:string,text:string;
    try{
      const data=await new Response(new Uint8Array(req.body),{headers:{'content-type':req.get('content-type')!}}).formData();
      const file=data.get('file');
      if(!file||typeof file==='string'||Array.from(data.keys()).length!==1||file.size>16384||
         !/^[\p{L}\p{N}_ ().-]{1,90}\.txt$/iu.test(file.name))throw Error();
      name=file.name;
      text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      if(!text.trim()||text.includes('\0'))throw Error();
    }catch{return problem(res,400,'Choose one UTF-8 .txt sample up to 16 KB.');}
    if(get(read(req))!==session)return res.sendStatus(401);
    const files=teamFiles(session);
    if(files.size>=5||Array.from(files.values()).some(f=>f.name===name))return problem(res,409,'Use a unique name and at most five samples.');
    if(session.uploading)return res.sendStatus(409);
    session.uploading=true;
    try{
      const file:Sample={name,...(store?await store(text):{text})};
      if(get(read(req))!==session){await discard(file);return res.sendStatus(401)}
      const key=randomUUID();
      files.set(key,file);
      setTimeout(()=>{
        if(files.delete(key))void discard(file);
      },Math.max(1,session.until-Date.now())).unref();
    }catch{return problem(res,503,'Atlas storage is temporarily unavailable.');}
    finally{session.uploading=false}
    res.redirect(303,'/api/oauth/reviewer');
  });
  r.route('/oauth/reviewer/approval/:id').get((req,res)=>{
    const a=get(read(req))?.actions?.get(req.params.id);
    if(!a||a.until<=Date.now())return problem(res,404,'This request is unavailable or has expired.');
    res.send(page('<p>Simulation only. No external action.</p><pre style="white-space:pre-wrap">'+escape(a.preview)+'</pre>'+
      (a.state==='pending'?'<form method=post><button name=decision value=yes>Approve simulation</button><button name=decision value=no>Decline</button></form>':a.state),'Review '+a.kind));
  }).post(form,(req,res)=>{
    const a=get(read(req))?.actions?.get(req.params.id);
    if(!a||a.until<=Date.now()||a.state!=='pending'||!['yes','no'].includes(req.body?.decision))return problem(res,409,'Approval unavailable.');
    a.state=req.body.decision==='yes'?'simulated':'declined';
    res.send(page('No external changes were made.','Request '+a.state));
  });
  r.post('/oauth/reviewer',form,async(req,res)=>{
    if(req.body?.email!==reviewerAddress)return problem(res,403,'Use the email assigned to the OpenAI review team.');
    const now=Date.now();
    while(attempts.length&&attempts[0]<now-3600000)attempts.shift();
    if(now-last<60000||attempts.length>=5)return problem(res,429,'Please wait before requesting another code. The limit is five per hour.');
    last=now; attempts.push(now);
    const code=randomInt(100000000).toString().padStart(8,'0'), browser=id();
    challenge={digest:hash(code),expires:now+300000,tries:5,browser};
    try{await deliverCode(reviewerAddress,code)}catch{challenge=undefined;return problem(res,503,'Email delivery is unavailable. Please try again later.')}
    set(res,browser);
    res.send(codePage());
  });
  r.post('/oauth/reviewer/verify',form,(req,res)=>{
    if(!challenge||challenge.browser!==read(req)||Date.now()>=challenge.expires||challenge.tries--<=0)return problem(res,403,'Request a new code in this browser.');
    if(
      typeof req.body?.code!=='string'||hash(req.body.code)!==challenge.digest)return res.status(403).send(codePage('Incorrect code. Please check the email and try again.'));
    challenge=undefined;
    return signedIn(res);
  });
  r.post('/oauth/reviewer/logout',async(req,res)=>{
    const k=hash(read(req)),owner=grants.get(k);
    for(const [key,g] of grants)if(key===k||g.session===k||g.session?.endsWith(':'+k))grants.delete(key);
    if(owner)await clearFiles(owner);
    res.clearCookie(cookie,{secure:true,path:'/'});res.send(page('<a href="/api/oauth/reviewer">Sign in again</a>','Signed out'));
  });
  r.get('/oauth/authorize',(req,res,next)=>{
    const session=read(req);
    if(!session)return next();
    if(req.query.client_id!=='cibo-chatgpt' && req.query.client_id!=='cibo-codex')return problem(res,403,'Exit the demo before connecting another client.');
    let auth:Auth;
    try{auth=authorization(req.query,origin)}catch{return res.sendStatus(400)}
    const scope=auth.scope??'documents:read';
    if(scope.split(' ').some(s=>!demoScopes.has(s)))return res.sendStatus(403);
    if(get(session)?.scope!=='session'){
      // A stale Atlas cookie must never fall through to a real account.
      // Bind the validated OAuth request to this browser for one login only.
      if(grants.size>=4096)return problem(res,429,'Please reconnect later.');
      const resume=put(300,scope,auth,'resume:'+hash(session));
      res.set('Referrer-Policy','strict-origin');
      res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      return res.send(page('<p>Your demo session expired. Sign in again to review the pending permissions.</p>'+loginForm(resume)+'<form method=post action="/api/oauth/reviewer/logout"><button>Exit demo</button></form>','Reviewer sign-in'));
    }
    return showConsent(res,auth,session);
  });
  function showConsent(res:express.Response,auth:Auth,session:string){
    const scope=auth.scope??'documents:read';
    const ticket=put(180,scope,auth,hash(session));
    // Preserve Origin on browser form POSTs without disclosing URL paths or query strings.
    res.set('Referrer-Policy','strict-origin');
    res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.send(page('<form method=post action="/api/oauth/reviewer/consent"><input type=hidden name=ticket value="'+ticket+'">Requested scopes for Atlas only<ul><li>'+scope.split(' ').join('</li><li>')+'</li></ul>Only Atlas samples are available. Approvals simulate actions in this session. Nothing is delivered or committed. <button>Allow sample access</button><button name=deny value=1>Deny</button></form>','Connect to ChatGPT'));
  }
  r.post('/oauth/reviewer/consent',form,(req,res)=>{
    const session=read(req),key=String(req.body?.ticket),g=get(key);
    if(!g?.auth||g.session!==hash(session)||get(session)?.scope!=='session')return problem(res,403,'This approval expired. Reconnect from ChatGPT.');
    grants.delete(hash(key));
    const url=new URL(g.auth.redirect_uri);
    url.searchParams.set('state',g.auth.state);
    url.searchParams.set('iss',origin);
    if(req.body.deny)url.searchParams.set('error','access_denied');
    else url.searchParams.set('code',put(60,g.scope,g.auth,'code:'+g.session));
    res.redirect(303,url.href);
  });
  r.post('/oauth/token',form,(req,res,next)=>{
    const b=req.body??{}, refresh=b.grant_type==='refresh_token',key=String(refresh?b.refresh_token:b.code);
    if(!key.startsWith('demo_'))return next();
    const g=get(key);
    if(!g?.clientId||b.client_id!==g.clientId||(b.resource!==undefined&&b.resource!==origin+'/api/mcp')||
      (b.scope!==undefined&&!sameScopes(b.scope,g.scope))||
      (refresh?!g.session?.startsWith('refresh:'):
        b.grant_type!=='authorization_code'||!g.session?.startsWith('code:')||!g.auth||
        b.redirect_uri!==g.auth.redirect_uri||typeof b.code_verifier!=='string'||!/^[-.\w~]{43,128}$/.test(b.code_verifier)||hash(b.code_verifier)!==g.auth.code_challenge))
      return res.status(400).json({error:'invalid_grant'});
    grants.delete(hash(key));
    const owner=g.session!.split(':')[1];
    const session=grants.get(owner);
    if(!session||session.until<=Date.now())return res.status(400).json({error:'invalid_grant'});
    const remaining=Math.floor((session.until-Date.now())/1000);
    if(remaining<1)return res.status(400).json({error:'invalid_grant'});
    const ttl=Math.min(1800,remaining);
    res.json({token_type:'Bearer',access_token:put(ttl,g.scope,undefined,'access:'+owner,g.clientId),
      expires_in:ttl,refresh_token:put(remaining,g.scope,undefined,'refresh:'+owner,g.clientId),scope:g.scope});
  });
  r.get('/reviewer/atlas/:plan',(req,res)=>{
    const text=atlas.find((_,i)=>String(i)===req.params.plan);
    if(!text)return res.sendStatus(404);
    res.send(page(text));
  });
  r.post('/mcp',(req,res,next)=>{
    if(!/^Bearer demo_/i.test(req.headers.authorization??''))return next();
    const g=get(req.headers.authorization!.slice(7));
    if(req.headers.origin&&req.headers.origin!==origin)return res.sendStatus(403);
    res.set('Cache-Control','no-store');
    if(!g?.session?.startsWith('access:')||(grants.get(g.session.slice(7))?.until??0)<=Date.now())return res.set('WWW-Authenticate',oauthChallenge(origin)+', error="invalid_token", error_description="Sign in to Atlas Demo again"').sendStatus(401);
    const server=new OAuthToolServer({name:'cibo-drive-atlas-demo',version:'0.2.8'});
    const scopes=g.scope.split(' ');
    const session=grants.get(g.session.slice(7))!;
    const actions=session.actions??=new Map<string,Action>();
    const allowed=(...required:string[])=>required.every(scope=>scopes.includes(scope));
    const sample='11111111-1111-4111-8111-111111111111';
    const address='atlas@example.invalid',recipient='pilot@example.invalid';
    const check=(ok:boolean)=>{if(!ok)throw new Error('Outside Atlas sample data')};
    const add=<S extends z.ZodRawShape>(name:string,description:string,inputSchema:S,
      lookup:(args:z.infer<z.ZodObject<S>>)=>unknown,write=false)=>{
      server.registerTool(name,{description:'Atlas simulation only. '+description,inputSchema:inputSchema as z.ZodRawShape,
        annotations:{readOnlyHint:!write,destructiveHint:false,openWorldHint:false,idempotentHint:!write}},
        async(args:unknown)=>{
          try{
            const result=await lookup(z.object(inputSchema).parse(args));
            return {content:[{type:'text' as const,text:JSON.stringify({demo:true,result})}]};
          }catch{return {isError:true,content:[{type:'text' as const,text:'Invalid or unavailable Atlas sample. No action taken.'}]}}
        });
    };
    const lookupAction=(key:string,kind:Action['kind'])=>{
      const a=actions.get(key);
      if(!a||a.kind!==kind||a.until<=Date.now())throw Error();
      return {state:a.state,preview:a.preview,expiresAt:new Date(a.until).toISOString(),approvalUrl:origin+'/api/oauth/reviewer/approval/'+key,externalChanges:false};
    };
    const prepare=(kind:Action['kind'],preview:string)=>{
      for(const [k,v] of actions)if(v.until<=Date.now())actions.delete(k);
      check(actions.size<20);
      const id=randomUUID();
      actions.set(id,{kind,preview,state:'pending',until:Math.min(session.until,Date.now()+1800000)});
      return {id,requestId:id,...lookupAction(id,kind)};
    };
    const stable=g.clientId==='cibo-chatgpt';
    if(stable)server.useStableCatalog(origin,scopes);
    else registerServiceConsent(server,origin,scopes,true,false,false,false);
    add('connection_status','Check team index and grants.',{},async()=>({team:'Atlas',index:{state:'ready',documents:atlas.length+(session.files?.size??0)+(await shared()).length},scopes,simulation:true}));
    const plans=atlas.map((text,i)=>({text,url:origin+'/api/reviewer/atlas/'+i}));
    const uploads=Array.from(teamFiles(session),([key,file])=>({...file,url:origin+'/api/oauth/reviewer/files/'+key}));
    add('search_passages','Search the Atlas team drive, including uploaded samples.',{question:z.string().min(1).max(2000)},async({question})=>[...plans,...uploads,...(await shared()).map(f=>({...f,url:origin+'/api/oauth/reviewer/shared/'+f.id}))].filter(p=>question.toLowerCase().split(/\s+/).some(w=>w.length>=2&&((('name' in p?p.name:'')+' '+p.text).toLowerCase().includes(w)))));
    add('search_comparison_evidence','Compare the initial and revised Atlas plans.',{questions:z.array(z.string().max(2000)).min(2).max(4)},({questions})=>questions.some(q=>/atlas|pilot/i.test(q))?plans:[]);
    add('list_labels','List project labels in the Atlas demo workspace and the sample sources associated with each label. Use this to identify which sources share a project label before comparing documents and email.',{},()=>[{name:'Atlas',sources:['Team plans','Sample mailbox','Atlas Demo']}]);
    if(stable||allowed('mail:read')){
      add('list_mail_accounts','List Atlas sample mailbox.',{},()=>({connections:[{id:sample,address,provider:'bizbee',sendEnabled:allowed('mail:draft'),chatSendEnabled:false}]}));
      add('list_mail_folders','List sample folders.',mailAccount.shape,a=>{check(a.connectionId===sample);return ['INBOX']});
      const mail={subject:'Atlas pilot approval',uid:1,uidValidity:'1',folder:'INBOX',sender:recipient};
      add('search_mail','Search the sample inbox by subject.',mailSearch.shape,a=>{
        check(a.connectionId===sample&&a.folder==='INBOX');
        return (!a.query||mail.subject.toLowerCase().includes(a.query.toLowerCase()))&&(!a.sender||a.sender===recipient)?[mail]:[];
      });
      add('read_mail','Open the approval request.',mailRead.shape,a=>{
        check(a.connectionId===sample&&a.uid===1&&a.uidValidity==='1'&&a.folder==='INBOX');
        return {...mail,body:'Please approve the three-week Atlas pilot.'};
      });
      if(stable||allowed('mail:draft')){
        add('prepare_mail_draft','Only when asked. Prepare a simulated new draft to pilot@example.invalid. Show preview and approvalUrl. No delivery.',draftInput.shape,a=>{
          check(a.connectionId===sample&&a.mode==='new'&&a.to.length===1&&a.to[0]===recipient&&!a.cc.length&&!a.bcc.length&&!a.fileIds.length&&!a.source&&!a.replacesExpiredId&&(!a.fromAddress||a.fromAddress===address)&&(!a.fromProvider||a.fromProvider==='bizbee'));
          return prepare('mail',[address+' → '+recipient,a.subject??'',a.body].join('\n'));
        },true);
        add('get_mail_draft_status','Check simulated approval state.',{id:z.uuid()},a=>lookupAction(a.id,'mail'));
      }
    }
    if(stable||allowed('storage:read')){
      const folder={drive:sample,root:'atlas',name:'Atlas Demo',create:false,readOriginal:true};
      add('list_mybox_folders','List allowed sample folders.',{},()=>({folders:[folder]}));
      add('browse_mybox','Find the sample plan.',browseBox.shape,a=>{
        check(a.drive===sample&&a.root==='atlas'&&(!a.folder||a.folder==='atlas'));
        return !a.query||'atlas-plan.txt'.includes(a.query.toLowerCase())?[{name:'Atlas-plan.txt',item:'plan'}]:[];
      });
      add('read_mybox_file','Read the sample plan.',readBox.shape,a=>{
        check(a.drive===sample&&a.root==='atlas'&&a.item==='plan');
        return a.encoding==='text'?atlas[1]:Buffer.from(atlas[1]).toString('base64');
      });
    }
    if(stable||allowed('repository:read')){
      const project='atlas/pilot';
      add('list_gitlab_projects','List sample projects.',{},()=>({projects:[{bindingId:sample,project}]}));
      add('read_gitlab_project','Inspect sample issue 1 or pipeline 7.',readInput,a=>{
        check(a.bindingId===sample&&['issues','issue','pipeline','pipelines'].includes(a.kind)&&(!a.iid||a.iid===(a.kind.startsWith('issue')?1:7)));
        return a.kind.startsWith('issue')?{iid:1,title:'Extend pilot to three weeks'}:{iid:7,status:'passed'};
      });
      add('inspect_gitlab_ci','Inspect sample pipeline 7 for atlas/pilot.',{project:z.string(),issueNumbers:z.array(z.number()).max(3).optional(),pipelineIds:z.array(z.number()).max(5).optional(),includeAcceptance:z.boolean().optional()},a=>{
        check(a.project===project&&(!a.issueNumbers||a.issueNumbers.every(n=>n===1))&&(!a.pipelineIds||a.pipelineIds.every(n=>n===7)));
        return {project,issue:1,pipeline:7,status:'passed',tests:3};
      });
    }
    if(stable||allowed('storage:read','repository:read')){
      add('list_google_svn_bindings','List sample bindings.',{},()=>[{bindingId:sample,label:'Atlas'}]);
      add('review_google_svn_changes','Compare the Atlas plan on Drive and SVN.',reviewInput,a=>{
        check(a.bindingId===sample);
        return [{fileId:'atlas-plan',name:'Atlas-plan.txt',googleDrive:atlas[1],svn:atlas[0],revision:12}];
      });
      if(stable||allowed('repository:write')){
        add('prepare_google_svn_commit','Prepare a simulated proposal only for atlas-plan.',prepareInput,a=>{
          check(a.bindingId===sample&&a.fileIds.length===1&&a.fileIds[0]==='atlas-plan');
          return prepare('svn',['Atlas-plan.txt',atlas[0],atlas[1],a.message].join('\n'));
        },true);
        add('approve_google_svn_commit','Return the human review link. Cannot approve or commit.',{requestId:z.uuid()},a=>lookupAction(a.requestId,'svn'));
      }
      add('get_google_svn_commit_status','Read the simulated decision.',{requestId:z.uuid()},a=>lookupAction(a.requestId,'svn'));
    }
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.once('close',()=>{void server.close()});
    express.json({limit:'64kb'})(req,res,err=>{
      if(err)return next(err);
      server.connect(transport).then(()=>transport.handleRequest(req,res,req.body)).catch(next);
    });
  });
  return r;
}
