"""Matched, disposable, single-host Linux benchmark. Never contacts production."""
import base64
import urllib.parse
import concurrent.futures as futures
import contextlib
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import statistics
import secrets
import subprocess
import threading
import time
import urllib.request
import urllib.error
import uuid

IMAGE = 'node:24-trixie-slim'
ORIGIN = 'http://127.0.0.1:3000'
MIB = 1024**2
ROOT = Path.cwd()
RUST = ROOT / 'apps/rust-api/target/release/cibo-rust-api'


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True).strip()


def seed():
    schema = 'bench_' + uuid.uuid4().hex
    result = subprocess.check_output(['node', '--env-file=.env', 'apps/api/compat/server.mjs'],
        env={**os.environ, 'CIBO_FIXTURE':'isolated', 'CIBO_MODE':'seed', 'CIBO_SCHEMA':schema}, text=True)
    ctx = json.loads(next(x[8:] for x in result.splitlines() if x.startswith('FIXTURE ')))
    return dict(ctx, schema=schema, assertion=secrets.token_hex(32))


@contextlib.contextmanager
def service(kind, ctx):
    # Same filesystem and kernel accounting for both processes. No sidecar in either cgroup.
    cmd = ['node','--max-old-space-size=112','apps/api/compat/server.mjs'] if kind in ('node','hybrid','reads') else ['/app/apps/rust-api/target/release/cibo-rust-api']
    cid = docker('run','-d','--network','host','--user','node','--cpus','1','--memory','232m','--memory-swap','232m',
        '--env-file','.env','-e','CIBO_NATIVE_READS='+('on' if kind=='reads' else 'off'),'-e','CIBO_EMBED_MODEL=fixture','-e','CIBO_EMBED_DIMENSIONS=3','-e','CIBO_CAPTURE_PORT='+str(ctx.get('capture','')),'-e','CIBO_SVN_PORT='+str(ctx.get('capture','')),'-e','CIBO_IMAP_PORT='+str(ctx.get('imap','')),'-e','CIBO_MAIL_SOURCE='+str(ctx.get('source','')),'-e','CIBO_GITLAB_PORT='+str(ctx.get('gitlab','')),'-e','CIBO_EMBED_PORT='+str(ctx.get('port','')),'-e','CIBO_RUST_CORE='+('isolated' if kind=='hybrid' else 'off'),'-e','CIBO_MODE=serve','-e','CIBO_FIXTURE=isolated','-e','CIBO_SCHEMA='+ctx['schema'],
        *(['-e','CIBO_STORAGE_MASTER_KEY='+'63'*32] if ctx.get('imap') else []),
        *(['-e','CIBO_STORAGE_MASTER_KEY='+'63'*32,'-e','CIBO_IMAP_TEST_CERT='+ctx['imap_cert'],'-e','CIBO_IMAP_TLS_PORT='+str(ctx['imap_tls'])] if ctx.get('imap_tls') else []),
        *(['-e','CIBO_STORAGE_MASTER_KEY='+'63'*32,'-e','CIBO_EMBED_URL=http://127.0.0.1:'+str(ctx['models'])+'/v1/embeddings',
           '-e','CIBO_TOPIC_URL=http://127.0.0.1:'+str(ctx['models'])+'/v1/chat/completions'] if ctx.get('models') else []),
        *(['-e','CIBO_GITLAB_ORIGINS=https://gitlab.example.invalid','-e','CIBO_STORAGE_MASTER_KEY='+'63'*32] if ctx.get('gitlab') else []),
        *(['-e','CIBO_SVN_ORIGINS=https://svn.example.invalid','-e','CIBO_SVN_COMMIT_ORIGINS=https://svn.example.invalid','-e','CIBO_DAV_TEST_PORT='+str(ctx['cloud']),'-e','CIBO_DRIVE_TEST_PORT='+str(ctx['cloud']),'-e','CIBO_STORAGE_MASTER_KEY='+'63'*32] if ctx.get('cloud') else []),
        *(['-e','CIBO_ATLAS_VERIFIER='+ctx['reviewer']] if ctx.get('reviewer') else []),
        '-e','CIBO_TEXT_INDEXER='+('on' if ctx.get('indexer') and kind=='rust' else 'off'),
        '-e','CIBO_TEST_ASSERTION='+ctx['assertion'],'-v',str(ROOT)+':/app:ro','-w','/app',IMAGE,*cmd)
    try:
        for _ in range(150):
            logs = docker('logs',cid)
            base = next((x[6:] for x in logs.splitlines() if x.startswith('READY ')),None)
            if base:
                break
            if docker('inspect','-f','{{.State.Running}}',cid) != 'true':
                raise RuntimeError(kind+' stopped during startup')
            time.sleep(.1)
        assert base and base.startswith('http://127.0.0.1:')
        pid = docker('inspect','-f','{{.State.Pid}}',cid)
        group = Path('/sys/fs/cgroup') / Path('/proc/'+pid+'/cgroup').read_text().split('0::/')[1].strip()
        assert int((group/'memory.max').read_text())==232*MIB
        assert (group/'cpu.max').read_text().split()==['100000','100000']
        client=Client(base,ctx)
        client.cid=cid
        yield client,group,Path('/proc/'+pid+'/status')
    except Exception:
        print('Failure in',kind,'OOM',docker('inspect','-f','{{.State.OOMKilled}}',cid),flush=True)
        docker('logs','--tail','8',cid)
        raise
    finally:
        docker('rm','-f',cid)


class Client:
    def __init__(self,base,ctx):
        self.base,self.ctx=base,ctx

    def call(self,path,body=None,status=200,method=None,**extra):
        headers={'Cookie':self.ctx['member'],'Origin':ORIGIN,'Content-Type':'application/octet-stream'}
        if isinstance(body,dict):
            headers['Content-Type']='application/json'
            body=json.dumps(body).encode()
        headers.update(extra)
        request=urllib.request.Request(self.base+path,body,headers,method=method)
        try:
            res=urllib.request.urlopen(request,timeout=95)
        except urllib.error.HTTPError as e:
            res=e
        with res:
            if res.status!=status:
                raise RuntimeError((path,res.status,status,res.read(120)))
            return res.read()

    def rpc(self,method,params,expect_error=False):
        data=json.loads(self.call('mcp',{'jsonrpc':'2.0','id':1,'method':method,'params':params},
            Cookie='',Authorization='Bearer '+self.ctx['token'],Accept='application/json, text/event-stream'))
        assert data['id']==1 and bool(data['result'].get('isError'))==expect_error,method
        return data['result']

    def search(self,mode,term):
        if mode=='web':
            return json.loads(self.call('search?q='+term))
        result=self.rpc('tools/call',{'name':'search_files','arguments':{'query':term,'limit':30}})
        return json.loads(result['content'][0]['text'])['entries']

    def upload(self,name,data,status=201):
        return self.call('files?parent='+self.ctx['root']+'&name='+name,data,status)

    def verify(self,saved,data):
        digest=hashlib.sha256(data).hexdigest()
        assert saved['sha256']==digest and saved['size']==len(data)
        assert hashlib.sha256(self.call('files/'+saved['id'])).hexdigest()==digest


def oauth_contract(node, other):
    for issuer,peer in [(node,other),(other,node)]:
        verifier=secrets.token_urlsafe(32)
        challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
        callback='http://127.0.0.1:36789/callback'
        consent=dict(client_id='cibo-codex',response_type='code',redirect_uri=callback,
                     state=uuid.uuid4().hex,code_challenge=challenge,code_challenge_method='S256',
                     scope='documents:read',approve=True)
        assert 'access_denied' in json.loads(peer.call('oauth/approve',dict(consent,approve=False)))['redirect']
        peer.call('oauth/approve',dict(consent,serviceScopes=['mail:read']),400)
        link=json.loads(peer.call('oauth/approve',consent))['redirect']
        code=urllib.parse.parse_qs(urllib.parse.urlsplit(link).query)['code'][0]

        def exchange(client,form,status=200):
            payload=urllib.parse.urlencode(dict(client_id='cibo-codex',**form)).encode()
            return json.loads(client.call('oauth/token',payload,status,Cookie='',
                              **{'Content-Type':'application/x-www-form-urlencoded'}))

        def check(client,token,status=200):
            msg={'jsonrpc':'2.0','id':1,'method':'tools/list','params':{}}
            result=client.call('mcp',msg,status,Cookie='',Authorization='Bearer '+token,
                               Accept='application/json, text/event-stream')
            if status==200:
                assert 'search_files' in [t['name'] for t in json.loads(result)['result']['tools']]

        initial=dict(grant_type='authorization_code',code=code,redirect_uri=callback,code_verifier=verifier)
        exchange(issuer,{**initial,'code_verifier':secrets.token_urlsafe(32)},400)
        grant=exchange(issuer,initial)
        assert grant['scope']=='documents:read' and grant['expires_in']==3600
        check(peer,grant['access_token'])
        form=dict(grant_type='refresh_token',refresh_token=grant['refresh_token'])
        exchange(peer,{**form,'scope':'documents:read documents:write'},400)
        rotated=exchange(peer,form)
        check(issuer,grant['access_token'],401)
        check(issuer,rotated['access_token'])
        exchange(issuer,form,400)
        check(peer,rotated['access_token'],401)
        callback='https://chatgpt.com/connector_platform_oauth_redirect'
        resource=ORIGIN+'/api/knowledge-mcp'
        consent=dict(consent,client_id='cibo-knowledge',resource=resource,redirect_uri=callback,approveOriginals=True)
        peer.call('oauth/approve',dict(consent,scope='documents:read documents:write'),400)
        link=json.loads(peer.call('oauth/approve',consent))['redirect']
        code=urllib.parse.parse_qs(urllib.parse.urlsplit(link).query)['code'][0]
        payload=urllib.parse.urlencode(dict(initial,client_id='cibo-knowledge',code=code,resource=resource,redirect_uri=callback)).encode()
        token=json.loads(issuer.call('oauth/token',payload,Cookie='',
                         **{'Content-Type':'application/x-www-form-urlencoded'}))['access_token']
        headers=dict(Cookie='',Authorization='Bearer '+token,Accept='application/json, text/event-stream')
        msg=dict(jsonrpc='2.0',id=1,method='tools/list',params={})
        catalogs=[]
        for client in (issuer,peer):
            client.call('mcp',msg,401,**headers)
            client.call('knowledge-mcp',msg,401,**dict(headers,Authorization='Bearer '+client.ctx['token']))
            tools=json.loads(client.call('knowledge-mcp',msg,**headers))['result']['tools']
            catalogs.append({t['name']:t for t in tools})
            assert set(catalogs[-1])=={'read_file_text','search_files'}
            for name,arguments in [('search_files',{'query':'no-such-knowledge-file'}),('create_folder',{'name':'forbidden'})]:
                request=dict(msg,method='tools/call',params=dict(name=name,arguments=arguments))
                result=json.loads(client.call('knowledge-mcp',request,**headers))['result']
                assert bool(result.get('isError'))==(name=='create_folder')
        assert catalogs[0]==catalogs[1]
    print('KNOWLEDGE MATCH read-only catalog, cross-resource rejection and search',flush=True)
    print('OAUTH cross-runtime code, refresh, scope and replay checks passed',flush=True)


def mail_contract(client):
    def invoke(name,arguments):
        return client.rpc('tools/call',dict(name=name,arguments=arguments))['structuredContent']
    accounts=invoke('list_mail_accounts',{})['connections']
    assert len(accounts)==1 and accounts[0]['address']=='demo@example.invalid'
    args=dict(connectionId=accounts[0]['id'],mode='new',to=['reader@example.invalid'],
              subject='Fixture review',body='Do not send.')
    preview=invoke('prepare_mail_draft',args)
    assert preview['state']=='pending' and preview['validMinutes']==30 and 'chatApprovalId' not in preview
    path='mail-drafts/'+preview['id']
    details=json.loads(client.call(path))
    assert details['mail']['text']==args['body'] and details['mail']['to']==args['to']
    def status():
        return invoke('get_mail_draft_status',{'id':preview['id']})['state']
    assert status()=='pending'
    edit=dict(nonce=details["nonce"],to=args["to"],cc=[],bcc=[],subject="Updated",body="Updated draft",fileIds=[])
    changed=json.loads(client.call(path,edit,method="PATCH"))
    assert changed["edited"] and changed["nonce"]!=details["nonce"] and changed["mail"]["text"]==edit["body"]
    client.call(path,edit,409,method="PATCH")
    client.call(path,{'action':'reject','nonce':changed['nonce']})
    assert status()=='rejected'
    client.call('mail-drafts',{**args,'to':args['to']*2},400)
    return {k:v for k,v in preview.items() if k not in ('id','expiresAt','expiresAtKst','approvalUrl')}


def anonymous_inventory(node, rust):
    """Compare every explicit Express verb against the running isolated servers."""
    inventory=json.loads(subprocess.check_output(['node','scripts/load/surface.mjs','--probe']))
    def probe(client,method,path,cookie=""):
        url=urllib.parse.urlsplit(client.base)
        assert url.hostname=='127.0.0.1'
        with contextlib.closing(http.client.HTTPConnection(url.hostname,url.port,timeout=10)) as c:
            c.request(method,path,None if method=='GET' else b'{}',
                      {'Origin':ORIGIN,'Content-Type':'application/json','Cookie':cookie})
            response=c.getresponse()
            response.read()
            return response.status

    total=present=equal=0
    differences=[]
    absent=[]
    failures=[]
    for pair in inventory['methods']:
        method,pattern=pair.split()
        total+=1
        path=pattern.replace('{}','474d2008-6672-455c-8c13-984590b436d6')
        expected=probe(node,method,path)
        actual=probe(rust,method,path)
        if pattern not in inventory['paths']:
            absent.append(pair)
            continue
        # A missing session may be rejected by middleware before method dispatch.
        # Probe once more with an expired fixture cookie to distinguish 405s.
        dispatched=probe(rust,method,path,rust.ctx['expired']) if actual==401 else actual
        # Both guest handlers conceal invalid links with 404. contract() also
        # exercises each with valid links issued by the other runtime.
        invalid_share=(pair in ('POST /api/shared/download','POST /api/shared/view')
                       and expected==actual==404)
        if dispatched not in (404,405) or invalid_share:
            present+=1
            if expected==actual:
                equal+=1
            else:
                differences.append([pair,expected,actual])
        else:
            absent.append(pair)
        if (actual>=500 and actual!=expected) or (expected in (401,403) and 200<=actual<300):
            failures.append([pair,expected,actual])
    print('ANONYMOUS HTTP',dict(explicit=total,responded=present,status_match=equal,missing_or_404=total-present),flush=True)
    print('ANONYMOUS DIFFERENCES',differences,flush=True)
    print('UNRESOLVED HTTP',absent,flush=True)
    assert not failures,failures
    assert not differences,differences
    assert not absent,absent
    assert total==present==equal and total>0,(total,present,equal)


def contract(candidate):
    ctx=seed()
    payload=b'cibo-round-trip'*9001
    with service('node',ctx) as (node,_,_),service(candidate,ctx) as (rust,_,_):
        if candidate=='rust':
            anonymous_inventory(node,rust)
        for client in (node,rust):
            assert json.loads(client.call('me'))==ctx['actor']
            client.call('me',Cookie='',status=401)
            client.call('me',Cookie=ctx['expired'],status=401)
            client.call('me',status=403,**{'X-Cibo-Team':'999'})
            client.call('mcp',{},status=401,Cookie='')
            client.call('files',b'x',status=403,Origin='https://other.invalid')
            client.upload('invalid.exe',b'no',400)
            init=client.rpc('initialize',{'protocolVersion':'2025-06-18','capabilities':{},'clientInfo':{'name':'bench','version':'1'}})
            assert 'tools' in init['capabilities']
            assert 'search_files' in [x['name'] for x in client.rpc('tools/list',{})['tools']]
        for path in ('oauth-protected-resource','oauth-protected-resource/api/mcp',
                     'oauth-protected-resource/api/knowledge-mcp','oauth-authorization-server'):
            def metadata(client):
                with urllib.request.urlopen(client.base.removesuffix('api/')+'.well-known/'+path,timeout=10) as r:
                    return json.load(r)
            assert metadata(node)==metadata(rust),path
        def catalog(client):
            return {t['name']:t for t in client.rpc('tools/list',{})['tools']}
        reference, observed = catalog(node), catalog(rust)
        print('CATALOG',candidate,len(reference),len(observed),'missing',len(reference.keys()-observed.keys()),flush=True)
        print('MISSING',candidate,sorted(reference.keys()-observed.keys()),flush=True)
        assert not (observed.keys()-reference.keys())
        for key in observed:
            assert reference[key]==observed[key],key
        assert reference==observed
        oauth_contract(node,rust)
        assert json.loads(node.call('me',Cookie=ctx['admin']))==json.loads(rust.call('me',Cookie=ctx['admin']))
        for path in ['admin/accounts','admin/accounts/pending-count','admin/team-invites']:
            rust.call(path,status=403)
            assert json.loads(node.call(path,Cookie=ctx['admin']))==json.loads(rust.call(path,Cookie=ctx['admin'])),path
        assert json.loads(node.call('team-invites'))==json.loads(rust.call('team-invites'))
        for client in (node,rust):
            client.call('admin/upload-policy',dict(limitMiB=65),403,Cookie=ctx['admin'])
        rust.call('admin/upload-policy',dict(limitMiB=1),403)
        args=dict(name='Research',description='Synthetic',terms=['Alpha'],active=True)
        row=json.loads(rust.call('admin/document-types',args,201,Cookie=ctx['admin']))
        assert row in json.loads(node.call('document-types',Cookie=ctx['admin']))
        rust.call('admin/document-types/'+row['id'],dict(args,active=False),Cookie=ctx['admin'])
        for issuer,peer in [(rust,node),(node,rust)]:
            grant=json.loads(issuer.call('mcp-tokens',dict(name='temporary'),201))
            token=grant.pop('token')
            assert grant in json.loads(peer.call('mcp-tokens'))
            peer.call('mcp-tokens/'+grant['id'],status=204,method='DELETE')
            issuer.call('mcp',{},401,Cookie='',Authorization='Bearer '+token)
        print('MANAGEMENT MATCH',candidate,'admin isolation, invitations, document types and token revocation',flush=True)
        for issuer,peer in [(node,rust),(rust,node)]:
            issuer.call('login',{'credential':'invalid'},401)
            req=urllib.request.Request(issuer.base+'login',json.dumps({'credential':ctx['assertion']}).encode(),
                {'Content-Type':'application/json','Origin':ORIGIN})
            with urllib.request.urlopen(req,timeout=10) as res:
                assert res.status==204
                session=res.headers['Set-Cookie'].split(';')[0]
            assert json.loads(peer.call('me',Cookie=session))['id']==ctx['actor']['id']
            peer.call('logout',{},204,Cookie=session)
            issuer.call('me',Cookie=session,status=401)
        items=[]
        for name,writer,reader in [('left.txt',node,rust),('right.txt',rust,node)]:
            data=name.encode()+payload
            saved=json.loads(writer.upload(name,data))
            items.append(saved["id"])
            reader.verify(saved,data)
            resource='files/'+saved['id']
            for client in (node,rust):
                assert client.call(resource+'/preview',Range='bytes=1-8',status=206)==data[1:9]
                assert client.call(resource+'/preview',Range='bytes=-21',status=206)==data[-21:]
                client.call(resource+'/preview',Range='bytes=4-2',status=416)
                client.call(resource+'/text/retry',{},204)
            reader.upload(name,b'conflict',409)
            for mode in ('web','mcp'):
                for client in (node,rust):
                    hits=client.search(mode,name)
                    assert [(r['id'],r['name'],r['size']) for r in hits]==[(saved['id'],name,len(data))],mode
        fields=dict(name="One",description="label",aliases=["One","A","A"],color="teal",inherit=True)
        label=json.loads(rust.call('labels',dict(label=fields)))
        path="labels/"+label['id']
        updated=json.loads(node.call(path,dict(revision=label['revision'],label=dict(fields,name="Two")),method="PUT"))
        rust.call(path,dict(revision=label['revision']),409,method="DELETE")
        q="?provider=team&item="
        data=dict(items=items,labels=[updated])
        assert json.loads(rust.call("labels/batch"+q+ctx["root"],data))==dict(items=2,added=2)
        assert json.loads(node.call("labels/batch"+q+ctx["root"],data))==dict(items=2,added=0)
        result=json.loads(rust.call("labels/assignment"+q+items[0],dict(updated,assigned=False),method="PUT"))
        assert result==json.loads(node.call("labels"+q+items[0]))
        assert json.loads(rust.call("labels"+q+items[1]))==json.loads(node.call("labels"+q+items[1]))
        rust.call(path,dict(revision=updated["revision"]),method="DELETE")
        print('LABEL MATCH',candidate,'revision, batch, direct assignment and removal',flush=True)
        note=json.loads(node.call('files/' +saved['id']+'/notes',{'title':'comparison','body':'uniquenotefixture'},201))
        for client in (node,rust):
            hits=client.search('web','uniquenotefixture')
            assert len(hits)==1 and hits[0]['note_match']['id']==note['id']
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],saved['id'],ctx['actor']['id']],check=True)
        errors=[]
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],saved['id'],ctx['actor']['id'],'catalog'],check=True)
        assert json.loads(node.call('keywords'))==[dict(key='pilot',label='Pilot',count=1)]
        for client in (node,rust):
            for scope in ('','&folderId='+ctx['root']):
                assert json.loads(client.call('keywords?topics=1'+scope))==[dict(key='pilot topic',label='Pilot topic',count=1)]
                url='search?q=&cards=1&folders=1&topics=1&keyword=pilot+topic'+scope
                for suffix in ('','&related=related+topic'):
                    cards=json.loads(client.call(url+suffix))
                    assert [c['id'] for c in cards]==[saved['id']]
                    assert cards[0]['ancestor_ids'][-1]==ctx['root'] and cards[0]['keywords']==['Pilot']
                assert json.loads(client.call(url+'&related=other'))==[]
                assert json.loads(client.call('search?cards=1&topics=1&keyword=pilot'+scope))==[]
            client.call('search?cards=1&related=other&keyword=pilot',status=400)
        for path in ('personal-svn','personal-svn/folders/'+ctx['root']+'/settings','personal-mail/sending','personal-mail/chat-send-connections',
                     'recent-files?ids='+saved['id']+','+saved['id']+',474d2008-6672-455c-8c13-984590b436d6',
                     'files/'+saved['id']+'/info','question-status','question-status?file='+saved['id'],
                     'keywords','search?keyword=PILOT','search?keyword=alias','personal-mail','personal-drives','personal-drives/auth-notices','gitlab','document-types','storage-roots',
                     'upload-policy','files/'+saved['id']+'/versions','files/'+saved['id']+'/text'):
            try:
                expected=json.loads(node.call(path))
                actual=json.loads(rust.call(path))
                assert expected==actual,(expected,actual)
                rust.call(path,Cookie='',status=401)
                print('WEB MATCH',candidate,path.split('/')[-1],flush=True)
            except Exception as ex:
                print('WEB MISMATCH',path,str(ex)[:500],flush=True)
                errors.append(path)
        file={'fileId':saved['id']}
        for name,args in [('search_files',{'keyword':'PILOT'}),('search_files',{'keyword':'unknown'}),
                          ('search_files',{'query':'right','keyword':'alias'}),('get_label_context',{'label':'pilot'}),('get_label_context',{'label':'unknown'}),
                          ('search_label_evidence',{'label':'unknown','teamQuestion':'April'}),
                          ('search_label_evidence',{'label':'pilot','teamQuestion':'April'}),
                          ('connection_status',{}),('list_mail_accounts',{}),('list_gitlab_projects',{}),
                          ('list_google_svn_bindings',{}),('list_file_versions',file),('get_workspace_permissions',{}),
                          ('get_workspace_permissions',{'itemId':saved['id']}),('get_file_metadata',file),('read_file_text',file),
                          ('read_file_text',{**file,'limit':1,'offset':1}),('list_document_types',{}),('list_folder',{'folderId':ctx['root'],'limit':1}),
                          ('list_folder',{}),('search_document_notes',{'query':'uniquenotefixture'})]:
            def invoke(client):
                out=client.rpc('tools/call',{'name':name,'arguments':args})['structuredContent']
                if name=='search_label_evidence':
                    out.pop('elapsedMs',None)
                    for source in out.get('sources',[]):source.pop('ms',None)
                return out
            try:
                expected,actual=invoke(node),invoke(rust)
                assert expected==actual,{k:(expected.get(k),actual.get(k)) for k in set(expected)|set(actual) if expected.get(k)!=actual.get(k)}
                print('MATCH',candidate,name,flush=True)
            except Exception as ex:
                print('MISMATCH',name,str(ex)[:500],flush=True)
                errors.append(name)
        assert not errors,errors
        for writer,reader,label in [(node,rust,'node'),(rust,node,'peer')]:
            entry=json.loads(writer.call('folders',dict(parent=ctx['root'],name='Folder '+label),201))
            assert entry['size'] is None and entry['sha256'] is None
            for path in ['folder','folder?id='+entry['id'],'destinations/'+saved['id'],'notes/'+note['id'],'files/'+saved['id']+'/notes']:
                expected=json.loads(writer.call(path))
                actual=json.loads(reader.call(path))
                assert expected==actual,(path,expected,actual)
                reader.call(path,status=401,Cookie='')
            prefix='entries/'+entry['id']+'/'
            impact=json.loads(writer.call(prefix+'impact'))
            assert impact==json.loads(reader.call(prefix+'impact'))
            reader.call(prefix+'move',dict(parent=entry['id']),400)
            reader.call(prefix+'rename',dict(name='Updated '+label,expectedName='wrong'),409)
            reader.call(prefix+'rename',dict(name='Updated '+label),204)
            writer.call(prefix+'trash',dict(impactToken=impact['token']),409)
            fresh=json.loads(writer.call(prefix+'impact'))
            reader.call(prefix+'trash',dict(impactToken=fresh['token']),204)
            assert json.loads(writer.call('trash'))==json.loads(reader.call('trash'))
            reader.call(prefix+'restore',{},204)
            assert not json.loads(writer.call('trash'))
            reader.call('files/'+saved['id']+'/thumbnail',status=404)
            created=json.loads(writer.call('files/'+saved['id']+'/notes',dict(title='created',body='source'),201))
            path='notes/'+created['id']
            before=json.loads(reader.call(path))
            values=dict(title='edited',body='updated',expectedUpdatedAt=before['updatedAt'])
            reader.call(path,values,403,method='PATCH',Origin='https://other.invalid')
            reader.call(path,values,204,method='PATCH')
            assert json.loads(writer.call(path))['body']=='updated'
            reader.call(path,values,409,method='PATCH')
            reader.call(path,None,204,method='DELETE')
            writer.call(path,status=404)
            reader.call('teams/active',dict(spaceId=999),403)
            reader.call('teams/active',dict(spaceId=1),204)
            reader.call('onboarding/seen',{},204)
        print('DIRECTORY MATCH',candidate,'folder, destinations, notes, stale edit, delete, session and team',flush=True)
        assert mail_contract(node)==mail_contract(rust)
        print('MAIL MATCH',candidate,'draft, review, reject, duplicate addresses',flush=True)
        for client in (node,rust):
            client.call('recent-files?ids=bad',status=400)
            client.call('files/'+saved['id']+'/chapters',status=404)
        demo=next(x for x in json.loads(node.call('personal-mail'))['connections'] if x['address']=='demo@example.invalid')
        path='personal-mail/'+demo['id']
        for suffix,body in [('/attachments',{'enabled':True}),('/drive-attachments',{'enabled':True}),
                            ('/chat-send',{'tokenId':None}),('/send',{'enabled':False}),('',{'enabled':False})]:
            updated=json.loads(rust.call(path+suffix,body,method='PATCH'))
            assert updated==json.loads(node.call(path+suffix,body,method='PATCH'))
        assert not any(updated[k] for k in ('sendEnabled','attachmentEnabled','driveAttachmentEnabled','chatSendEnabled','mcpEnabled'))
        for client in (node,rust):
            client.call(path+'/send',{'enabled':True},403,method='PATCH')
        rust.call(path,None,204,method='DELETE')
        assert [x['address'] for x in json.loads(node.call('personal-mail'))['connections']]==['hidden@example.invalid']
        print('GRANTS MATCH',candidate,'attachment, chat, revoke, refusal and disconnect',flush=True)
        drives=json.loads(node.call('personal-drives'))['connections']
        assert len(drives)==2
        for drive in drives:
            path='personal-drives/'+drive['id']
            rust.call(path,status=403,method='DELETE',Origin='https://other.invalid')
            rust.call(path,status=401,method='DELETE',Cookie='')
            rust.call(path,status=204,method='DELETE')
            node.call(path,status=404,method='DELETE')
        assert not json.loads(node.call('personal-drives'))['connections']
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],saved['id'],ctx['actor']['id'],'membership'],check=True)
        admin=ctx['admin']
        for path in ['admin/indexing','team/indexing','admin/indexing/usage','admin/catalog/bibliography-candidates?format=pdf','admin/catalog/reprocess?ids='+saved['id']]:
            rust.call(path,status=403)
            assert json.loads(node.call(path,Cookie=admin))==json.loads(rust.call(path,Cookie=admin)),path
        result=json.loads(rust.call('admin/indexing/reprocess',dict(items=[dict(id=saved['id'],revision=999,status='failed')]),Cookie=admin))
        assert result==dict(queued=0,skipped=1)
        rust.call('admin/indexing/'+saved['id']+'/retry',dict(stage='extraction'),409,Cookie=admin)
        assert json.loads(rust.call('admin/indexing/isbn-enrichment',dict(enabled=False),Cookie=admin))==dict(enabled=False)
        assert not json.loads(node.call('admin/indexing',Cookie=admin))['isbnEnrichment']
        assert json.loads(rust.call('admin/catalog/reprocess',dict(fileIds=[saved['id']]),202,Cookie=admin))['queued']==[saved['id']]
        assert json.loads(node.call('admin/catalog/reprocess?ids='+saved['id'],Cookie=admin))['pending']==1
        for path in ('admin/storage','team/storage'):
            assert json.loads(node.call(path,Cookie=admin))==json.loads(rust.call(path,Cookie=admin)),path
        rust.call('admin/storage',status=403)
        rust.call('team/storage/1/import-environment',{},403,Cookie=admin)
        rust.call('admin/storage/1/test',{},Cookie=admin)
        for paused in (True,False):
            rust.call('admin/storage/1/write-state',dict(paused=paused),204,Cookie=admin)
            assert json.loads(node.call('admin/storage',Cookie=admin))[0]['writesPaused']==paused
        rust.call('admin/backup',status=503,Cookie=admin)
        print("STORAGE MATCH",candidate,flush=True)
        path='files/'+saved['id']+'/shares'
        for writer,reader in ((node,rust),(rust,node)):
            share=json.loads(writer.call(path,dict(expiresAt='2090-01-01T00:00:00.000Z',allowDownload=True),201,Cookie=admin))
            body=dict(token=share['path'].split('#')[1])
            assert json.loads(reader.call('shared/view',body,Cookie=''))==json.loads(writer.call('shared/view',body,Cookie=''))
            assert reader.call('shared/download',body,Cookie='')==writer.call('shared/download',body,Cookie='')
            assert json.loads(reader.call(path,Cookie=admin))==json.loads(writer.call(path,Cookie=admin))
            reader.call(path+'/'+share['id'],status=204,method='DELETE',Cookie=admin)
            writer.call('shared/view',body,404,Cookie='')
        print("SHARE MATCH",candidate,flush=True)
        policy='ai-folders/'+ctx['root']
        jobs='ai-jobs/folder/'+ctx['root']
        for path in (policy,jobs):
            assert json.loads(node.call(path,Cookie=admin))==json.loads(rust.call(path,Cookie=admin)),path
        before=json.loads(node.call(policy,Cookie=admin))['policy']
        rust.call('ai-jobs/retention',dict(keep=0),400,Cookie=admin)
        rust.call('ai-jobs/retention',dict(keep=12),204,Cookie=admin)
        assert json.loads(node.call(jobs,Cookie=admin))['keep']==12
        updated=dict(before,mode='blocked',managerId=None,chatgptOriginals=False)
        rust.call(policy,updated,Cookie=admin)
        rust.call(policy,updated,409,Cookie=admin)
        current=json.loads(node.call(policy,Cookie=admin))['policy']
        assert current['mode']=='blocked'
        node.call(policy,dict(before,version=current['version']),Cookie=admin)
        for path in ('files/'+saved['id']+'/catalog','keywords/relations?keyword=Pilot'):
            assert json.loads(node.call(path))==json.loads(rust.call(path)),path
        path='files/'+saved['id']+'/catalog'
        rust.call(path,dict(documentType=None,project='trial'),403)
        rust.call(path,dict(documentType=None,project='trial'),204,Cookie=admin)
        assert json.loads(node.call(path))['project']=='trial'
        rust.call(path,dict(documentType=None,project=None),204,Cookie=admin)
        rust.call('notes/'+note['id']+'/author-avatar',status=404)
        for client in (node,rust):
            with urllib.request.urlopen(urllib.request.Request(client.base+'me/access-events',headers={'Cookie':admin}),timeout=3) as event:
                assert event.readline()==b'retry: 2000\n' and event.readline()==b'data: refresh\n'
        print("CATALOG AND EVENTS MATCH",candidate,flush=True)
        print("AI POLICY MATCH",candidate,flush=True)
        print("INDEX ADMIN MATCH",candidate,"scoped lists, usage, stale revisions, ISBN setting and catalog queue",flush=True)
        rust.call('logout',{},204)
        node.call('me',status=401)
        rust.call('me',status=401)
        print(candidate,'CONTRACT passed: session, expiry, team, origin, MCP, bidirectional S3, search, conflicts, logout',flush=True)


def restore_contract():
    ctx=seed()
    with service('node',ctx) as (node,_,_),service('rust',ctx) as (rust,_,_):
        current=json.loads(node.upload('current.txt',b'newer'))
        prior=json.loads(node.upload('previous.txt',b'older'))
        file=current['id']
        path='files/'+file+'/versions'
        for client in (rust,node):
            client.call('ai-jobs/conflict/'+file,status=409)
            client.call(path+'/restore',dict(expectedRevision=0,sourceRevision=0),400)
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],file,prior['id'],'history'],check=True)
        request=dict(expectedRevision=1,sourceRevision=0)
        rust.call(path+'/restore',dict(request,expectedRevision=2),409)
        result=json.loads(rust.call(path+'/restore',request))
        assert result['revision']==2 and result['id']==file
        node.verify(result,b'older')
        for client in (rust,node):
            assert result==json.loads(client.call(path+'/restore',request))
        assert json.loads(node.call(path))==json.loads(rust.call(path))
        rolled=json.loads(node.call(path+'/restore',dict(expectedRevision=2,sourceRevision=1)))
        rust.verify(rolled,b'newer')
        job=json.loads(subprocess.check_output(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],file,ctx['actor']['id'],'rename-job']))
        undo='ai-jobs/'+job['job']+'/restore'
        events=job["events"]
        assert len(events)==2
        rust.call(undo,dict(confirmed=False,events=events),400)
        partial=json.loads(rust.call(undo,dict(confirmed=True,events=events[1:])))
        assert not partial['results'][0]['restored']
        request=dict(confirmed=True,events=events)
        assert json.loads(rust.call(undo,request))['results']==[dict(id=i,restored=True) for i in events]
        assert not json.loads(node.call(undo,request))['results']
        assert node.search('web','current.txt')[0]['id']==file
        conflict=subprocess.check_output(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],file,ctx['actor']['id'],'conflict'],text=True).strip()
        path='ai-jobs/conflict/'+conflict
        assert json.loads(node.call(path))==json.loads(rust.call(path))
        decision=dict(confirmed=True,revision=3,choices={'line:1:1':'draft'})
        rust.call(path,dict(decision,revision=2),409)
        result=json.loads(rust.call(path,decision))
        assert result['revision']==4 and result['reworked']
        node.verify(result,b'chosen')
        rust.call(path,decision,409)
        print('AI CONFLICT MATCH reviewed text, stale choices, history and replay',flush=True)
        print('AI UNDO MATCH continuous history, confirmation, duplicate and skipped events',flush=True)
        print('RESTORE MATCH stale requests, idempotence, hash, history and reverse restore',flush=True)


def account_contract():
    ctx=seed()
    with service('node',ctx) as (node,_,_),service('rust',ctx) as (rust,_,_):
        admin=ctx['admin']
        uid=ctx['actor']['id']
        key='admin/accounts/'+uid
        def account():
            return next(r for r in json.loads(node.call('admin/accounts',Cookie=admin)) if r['id']==uid)
        email=account()['email']
        values=dict(status='active',role='editor',teamRole='editor',access=True,purge=True)
        rust.call(key,values,403)
        rust.call(key,dict(values,teamRole='viewer'),400,Cookie=admin)
        purge="trash/purge/"
        item=json.loads(node.call("folders",dict(parent=ctx["root"],name="purge test"),201))["id"]
        node.call("files?parent="+item+"&name=purge.txt",b"purge",201)
        prefix="entries/"+item+"/"
        impact=json.loads(node.call(prefix+"impact"))
        node.call(prefix+"trash",dict(impactToken=impact["token"]),204)
        target=dict(scope="selected",id=item)
        rust.call(purge+"preview",target,403)
        rust.call(key,values,204,Cookie=admin)
        expected=json.loads(node.call(purge+"preview",target))
        preview=json.loads(rust.call(purge+"preview",target))
        rust.call(purge+"confirm",dict(target,token=expected.pop("token")),409)
        confirm=dict(target,token=preview.pop("token"))
        assert expected==preview and preview["bytes"]==5
        rust.call(key,dict(values,purge=False),204,Cookie=admin)
        rust.call(purge+"confirm",confirm,403)
        rust.call(key,values,204,Cookie=admin)
        assert json.loads(rust.call(purge+"confirm",confirm))==dict(queued=1)
        rust.call(purge+"confirm",confirm,409)
        assert not json.loads(node.call("trash"))
        print("PURGE MATCH preview, revocation, invalid and replayed signatures, queue",flush=True)
        assert account()['purge'] is True
        rust.call('me/withdraw',dict(id=uid,action='withdraw',email='wrong@example.invalid'),409)
        result=json.loads(rust.call('me/withdraw',dict(id=uid,action='withdraw',email=email)))
        node.call('me',status=401)
        assert account()['withdrawUntil']==result['until']
        rust.call(key+'/delete',dict(id=uid,action='delete',email=email),Cookie=admin)
        assert not any(r['id']==uid for r in json.loads(node.call('admin/accounts',Cookie=admin)))
        print('ACCOUNT MATCH membership, invalid roles, withdrawal, session revocation and deletion',flush=True)


def metric(group,file,key):
    return int(dict(line.split() for line in (group/file).read_text().splitlines())[key])


def rss(proc):
    return int(next(x.split()[1] for x in proc.read_text().splitlines() if x.startswith('VmRSS:')))/1024


_log_lock = threading.Lock()


def measurement(key, kind, trial, values):
    # Persist only numeric summaries. Never forward HTTP data or run logs.
    root = os.getenv('CIBO_BENCHMARK_DIR')
    if not root:
        return
    assert key in ('me','web','mcp','roots','config','soak')
    assert kind in ('node','reads','rust','hybrid')
    row = {k:values[k] for k in ('n','avg','p95','max','oom','peak') if k in values}
    assert all(type(v) in (int,float) and math.isfinite(v) and v>=0 for v in row.values())
    row.update(case=key, mode=kind, trial=int(trial), unit='ms', revision=os.environ['GITHUB_SHA'],
               run=int(os.environ['GITHUB_RUN_ID']), attempt=int(os.environ['GITHUB_RUN_ATTEMPT']))
    with _log_lock:
        Path(root).mkdir(parents=True,exist_ok=True)
        with (Path(root)/'summary.jsonl').open('a',encoding='utf-8') as f:
            print(json.dumps(row,allow_nan=False),file=f)


def summary(xs):
    return dict(n=len(xs),avg=round(statistics.mean(xs),3),p95=round(sorted(xs)[math.ceil(.95*len(xs))-1],3),max=round(max(xs),3))


def run(kind,count,rounds,trial):
    with service(kind,seed()) as (client,group,proc):
        assert json.loads(client.call('me'))==client.ctx['actor']
        time.sleep(.3)
        idle=rss(proc)
        samples=[idle]
        stop=threading.Event()
        def monitor():
            while not stop.wait(.05):
                try:
                    samples.append(rss(proc))
                except (OSError,StopIteration):
                    return
        thread=threading.Thread(target=monitor,daemon=True)
        thread.start()
        durations=[]
        walls=[]
        after=[]
        cpu=0
        try:
            with futures.ThreadPoolExecutor(count) as pool:
                for wave in range(rounds):
                    data=[bytes([1+i+count*wave])*(35*MIB) for i in range(count)]
                    barrier=threading.Barrier(count,timeout=15)
                    def transfer(i):
                        barrier.wait()
                        t=time.monotonic()
                        saved=json.loads(client.upload(str(i+count*wave)+'.txt',data[i]))
                        client.verify(saved,data[i])
                        return time.monotonic()-t
                    start=metric(group,'cpu.stat','usage_usec')
                    t=time.monotonic()
                    durations.extend(pool.map(transfer,range(count)))
                    walls.append(time.monotonic()-t)
                    cpu+=metric(group,'cpu.stat','usage_usec')-start
                    del data
                    time.sleep(1 if rounds>1 else .3)
                    after.append(round(rss(proc),1))
        finally:
            stop.set()
            thread.join()
        oom=metric(group,'memory.events','oom_kill')
        print('TRANSFER',kind,trial,count,rounds,json.dumps(dict(summary(durations),
            seconds=[round(x,4) for x in durations],cpu_s=round(cpu/1e6,3),wall_s=round(sum(walls),3),
            idle=round(idle,1),peakRSS=round(max(samples),1),after=after,oom=oom,
            peak=round(int((group/'memory.peak').read_text())/MIB,1))),flush=True)
        assert not oom
        if rounds>1:
            for mode in ('me','web','mcp','roots','config'):
                def read(_):
                    start=time.monotonic()
                    if mode=='config':
                        with urllib.request.urlopen(client.base+'config',timeout=5) as response:
                            assert response.status==200 and 'clientId' in json.load(response)
                            if kind=='reads':
                                assert response.headers.get('X-Cibo-Runtime')=='rust'
                    elif mode=='roots':
                        assert json.loads(client.call('storage-roots'))[0]['id']==client.ctx['root']
                    elif mode=='me':
                        assert json.loads(client.call('me'))==client.ctx['actor']
                    else:
                        assert len(client.search(mode,'.txt'))==25
                    return (time.monotonic()-start)*1000
                read(0)
                with futures.ThreadPoolExecutor(5) as pool:
                    values=list(pool.map(read,range(100)))
                measurement(mode,kind,trial,summary(values))
                print('LATENCY_MS',kind,trial,mode,json.dumps(summary(values)),flush=True)


if __name__=='__main__':
    if os.getenv('GITHUB_ACTIONS')!='true' or not RUST.exists():
        raise SystemExit('Requires an isolated GitHub Linux runner')
    account_contract()
    restore_contract()
    for candidate in ('rust','hybrid','reads'):
        contract(candidate)
    for kind in ('node','hybrid','rust','reads'):
        ctx=seed()
        with service(kind,ctx) as (client,_,_):
            saved=json.loads(client.upload('restart.txt',b'restart'))
        with service(kind,ctx) as (client,_,_):
            client.verify(saved,b'restart')
            client.upload('restart.txt',b'duplicate',409)
            assert client.search('mcp','restart.txt')[0]['id']==saved['id']
        print('RESTART passed',kind,flush=True)
    for i,(count,rounds) in enumerate([(1,1),(3,1),(5,1),(5,5),(5,5)]):
        for kind in (('node','rust','hybrid','reads') if i%2==0 else ('reads','hybrid','rust','node')):
            run(kind,count,rounds,i)
