"""Drive both implementations through identical OpenAI-format local embeddings."""
import http.server
import threading
import subprocess
import json
import os
from compare import seed, service, RUST, summary
from concurrent.futures import ThreadPoolExecutor
import time


class Vectors(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path == '/v1/chat/completions':
            self.rfile.read(int(self.headers['content-length']))
            assert self.headers.get('authorization')=='Bearer fixture-key'
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.end_headers()
            self.wfile.write(json.dumps(dict(choices=[dict(message=dict(content='{"topics":[]}'))],
                                               usage=dict(total_tokens=15))).encode())
            return
        assert self.path == '/v1/embeddings'
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        assert body['model']=='fixture'
        assert 1<=len(body['input'])<=8
        vectors=[dict(index=i,embedding=[0,1,0] if 'April' in q else [1,0,0]) for i,q in enumerate(body['input'])]
        data = json.dumps(dict(model='fixture', data=vectors[::-1])).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def models(port):
    ctx = dict(seed(),models=port)
    admin = ctx['admin']
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        def read(path):
            expected = json.loads(node.call(path,Cookie=admin))
            assert 'fixture-key' not in json.dumps(expected)
            assert json.loads(rust.call(path,Cookie=admin)) == expected, path
            return expected
        path = 'admin/models'
        for url in (path,'admin/embedding-key'):
            rust.call(url,status=403)
            read(url)
        rust.call('admin/embedding-key',dict(key='fixture-key'),409,Cookie=admin)
        args = dict(model='fixture',enabled=True,revision=0,dimensions=3,key='fixture-key',
                    inputRate=.25,outputRate=None)
        rust.call(path+'/embedding',args,403)
        rust.call(path+'/embedding',dict(args,dimensions=2),409,Cookie=admin)
        rust.call(path+'/embedding',dict(args,dimensions=2,confirmReindex=True),422,Cookie=admin)
        assert read(path)['embedding']['revision']==0
        for kind,dims in [('embedding',3),('inference',0)]:
            url=path+'/'+kind
            body=dict(args,dimensions=dims)
            value=json.loads(rust.call(url,body,Cookie=admin))
            assert value['configured'] and value['revision']==1 and read(path)[kind]==value
            rust.call(url,body,409,Cookie=admin)
            node.call(url,dict(body,revision=1,enabled=False),Cookie=admin)
            assert not read(path)[kind]['enabled']
        print('MODEL MATCH roles, configuration, verified updates, sealed keys, stale revisions and disabling',flush=True)


def contract(port):
    ctx = dict(seed(),port=port)
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        record=json.loads(node.upload('rag.txt',b'fixture'))
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],
                        record['id'],ctx['actor']['id'],'index'],check=True)
        def catalog(c):
            return {t['name']:t for t in c.rpc('tools/list',{})['tools']}
        a,b=catalog(node),catalog(rust)
        assert a==b,sorted(k for k in a.keys()|b.keys() if a.get(k)!=b.get(k))
        uri=b['compare_documents']['_meta']['ui']['resourceUri']
        init=rust.rpc('initialize',{'protocolVersion':'2025-06-18','capabilities':{},
                                    'clientInfo':{'name':'fixture','version':'1'}})
        assert 'resources' in init['capabilities']
        assert [item['uri'] for item in rust.rpc('resources/list',{})['resources']]==[uri]
        assert rust.rpc('resources/templates/list',{})['resourceTemplates']==[]
        assert rust.rpc('resources/read',{'uri':uri})['contents']==node.rpc('resources/read',{'uri':uri})['contents']
        denied=json.loads(rust.call('mcp',{'jsonrpc':'2.0','id':2,'method':'resources/read',
                          'params':{'uri':'ui://cibo-drive/unknown'}},Cookie='',
                          Authorization='Bearer '+ctx['token'],Accept='application/json, text/event-stream'))
        assert denied['error']['code']==-32002 and 'result' not in denied
        print('RAG CATALOG',len(a),len(b),sorted(a.keys()-b.keys()),flush=True)
        for mode in ('web','mcp'):
            for q,expected in [('시작일',0),('April',1)]:
                def query(c):
                    args={'question':q,'folderId':ctx['root']}
                    if mode=='web':
                        return json.loads(c.call('search/passages',args))
                    return c.rpc('tools/call',{'name':'search_passages','arguments':args})['structuredContent']
                left,right=query(node),query(rust)
                assert left['results'] and left['results'][0]['segment']==expected,(left,right)
                assert left==right,(left,right)
                print('RAG MATCH',mode,expected,flush=True)
        for name,field in [('get_label_context','question'),('search_label_evidence','teamQuestion')]:
            def labeled(c):
                out=c.rpc('tools/call',{'name':name,'arguments':{'label':'pilot',field:'April'}})['structuredContent']
                out.pop('elapsedMs',None)
                for source in out.get('sources',[]):source.pop('ms',None)
                return out
            left,right=labeled(node),labeled(rust)
            assert left==right and 'The project ends in April.' in json.dumps(left),(left,right)
            print('RAG MATCH',name,flush=True)
        def pair(name,args):
            def invoke(c):
                return c.rpc('tools/call',dict(name=name,arguments=args))
            left,right=invoke(node),invoke(rust)
            for key in ['structuredContent','_meta']:
                if left.get(key)!=right.get(key):
                    l,r=left.get(key,{}),right.get(key,{})
                    raise AssertionError((name,key,{k:(l.get(k),r.get(k)) for k in set(l)|set(r) if l.get(k)!=r.get(k)}))
            print('RAG MATCH',name,flush=True)
            return left['structuredContent']
        check=pair('search_passages',dict(question='April',fileId=record['id'],fields=[
            dict(label='종료',aliases=['April']),dict(label='Unknown')]))
        doc=check['documents'][0]
        assert doc['unmatchedFieldIndexes']==[1]
        assert doc['conditionEvidence'][0]['quote']=='The project ends in April.'
        assert doc['conditionEvidence'][1]['status']=='unconfirmed'
        items=[dict(fileId=record['id'],revision=0)]
        assert pair('get_comparison_covers',dict(items=items))['available']==1
        assert pair('get_comparison_covers',dict(items=[dict(fileId=record['id'],revision=1)]))['available']==0
        args=dict(question='April',fileIds=[record['id']],includeWorkDocuments=True)
        assert pair('compare_documents',args)['books'][0]['evidence']
        assert pair('compare_documents',dict(args,responseMode='compact'))['books']
        web=dict(question='April',compare=True,folderId=ctx['root'])
        assert json.loads(node.call('search/passages',web))==json.loads(rust.call('search/passages',web))
        other=json.loads(node.upload('second.txt',b'second'))
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],other['id'],ctx['actor']['id'],'second'],check=True)
        hints=[dict(fileId=f['id'],expectedRevision=0) for f in [record,other]]
        result=pair('search_comparison_evidence',dict(questions=['April','시작일'],hints=hints,limit=1))
        assert result['distinctDocumentCount']==2 and len(result['citations'])==2
        titles=dict(questions=['April','시작일'],hints=[dict(requiredTitle='rag'),dict(requiredTitle='second')],limit=1)
        for client in [node,rust]:
            found=client.rpc('tools/call',dict(name='search_comparison_evidence',arguments=titles))['structuredContent']
            assert [t['identity']['fileId'] for t in found['targets']]==[record['id'],other['id']]
            assert all(t['identity']['status']=='specified_title' for t in found['targets'])
        print('RAG MATCH verified title identities and condition excerpts',flush=True)
        adjacent=json.loads(node.upload('pilot-memo.txt',b'adjacent'))
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],adjacent['id'],ctx['actor']['id'],'second'],check=True)
        def scoped(c):
            opts=dict(label='pilot',teamQuestion='April',includeOutsideTeam=True)
            out=c.rpc('tools/call',dict(name='search_label_evidence',arguments=opts))['structuredContent']
            out.pop('elapsedMs',None)
            for source in out['sources']:source.pop('ms',None)
            return out
        left,right=scoped(node),scoped(rust)
        assert left==right,(left,right)
        assert [(s['scope'],{x['id'] for x in s['items']}) for s in left['sources']]==[('label',{record['id']}),('outside_label',{adjacent['id']})]
        print('RAG MATCH separate authorized label and outside evidence',flush=True)
        for opts in [dict(myboxFilename='Atlas'),dict(googleSvnFocus=['April']),
                     dict(wbs=dict(asOf='2027-01-01',terms=['test'])),
                     dict(mail=dict(provider='bizbee',terms=['pilot'])),
                     dict(weekly=dict(mode='wbs_gitlab',start='2026-12-26',end='2027-01-01'))]:
            def evidence(c):
                out=c.rpc('tools/call',dict(name='search_label_evidence',arguments=dict(label='pilot',**opts)))
                assert 'structuredContent' in out, (list(opts),out.get('isError'))
                value=out['structuredContent']
                assert value.get('sources'),list(opts)
                if 'weekly' in opts:
                    assert value['weekly']['coverage']['analyzedRows']==0
                    for field in ('tasks','issueMapping','possibleOmissionRefs','unverifiedRefs'):
                        assert value['weekly'][field]==[],field
                    assert all('ms' not in s for s in value['sources'])
                if 'wbs' in opts:
                    assert value['asOf']==opts['wbs']['asOf'] and 'comparison' in value
                return ([(s['source'],s['scope'],s['status'],s['limited'],len(s['items'])) for s in value['sources']],value['notices'])
            left,right=evidence(node),evidence(rust)
            assert left==right,(list(opts),left,right)
            print('RAG MATCH evidence',next(iter(opts)),flush=True)
        # Repeated queries intentionally include any per-runtime query cache.
        for wave,order in enumerate([(node,rust),(rust,node)]):
            for client in order:
                def timed_request(i):
                    args=dict(question='April' if i%2 else '시작일',fileId=record['id'],limit=1)
                    t=time.perf_counter()
                    response=client.rpc('tools/call',dict(name='search_passages',arguments=args))['structuredContent']
                    ms=(time.perf_counter()-t)*1000
                    assert response['results'][0]['segment']==i%2
                    assert response['results'][0]['fileId']==record['id'] and response['citations'][0]['markdown']
                    return ms
                with ThreadPoolExecutor(5) as pool:
                    list(pool.map(timed_request,range(10)))
                    times=list(pool.map(timed_request,range(100)))
                print('RAG_LATENCY_MS','node' if client is node else 'rust',wave,json.dumps(summary(times)),flush=True)
        rust.call('search/passages',{'question':'April'},401,Cookie='')
        rust.call('search/passages',{'question':'April'},403,**{'X-Cibo-Team':'999'})


def automatic_index(port):
    # New isolated database. No precomputed text or vectors are inserted here.
    ctx=dict(seed(),port=port)
    with service('rust',ctx) as (rust,_,_):
        resumed=json.loads(rust.upload('resumable.txt',b'checkpoint'))
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],resumed['id'],ctx['actor']['id'],'checkpoint'],check=True)
        pending=json.loads(rust.upload('resume.md','시작일은 5일입니다.\r\nThe project ends in April.'.encode()))
    ctx['indexer']=True
    with service('rust',ctx) as (rust,_,_),service('node',ctx) as (node,_,_):
        new=json.loads(rust.upload('fresh.txt','시작일은 6일입니다.\nThe project begins in April.'.encode()))
        empty=json.loads(rust.upload('blank.txt',b'  \r\n'))
        invalid=json.loads(rust.upload('invalid.txt',b'bad\x00text'))
        for item,state in [(pending,'ready'),(new,'ready'),(empty,'empty'),(invalid,'extraction_failed')]:
            path='files/'+item['id']+'/info'
            for _ in range(100):
                info=json.loads(rust.call(path))
                if info['knowledge_state']==state:
                    break
                time.sleep(.1)
            assert info['knowledge_state']==state,info
            assert info==json.loads(node.call(path))
            if state!='ready':
                continue
            for question,segment in [('시작일',0),('April',1)]:
                args=dict(fileId=item['id'],question=question,limit=1)
                def search(client):
                    return client.rpc('tools/call',dict(name='search_passages',arguments=args))['structuredContent']
                a,b=search(rust),search(node)
                assert a==b and a['results'][0]['segment']==segment and a['citations'][0]['markdown'],(a,b)
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],resumed['id'],ctx['actor']['id'],'check-index'],check=True)
        print('AUTO INDEX MATCH upload, restart, Korean, English, citations, blank and invalid text',flush=True)


if __name__=='__main__':
    assert os.getenv('GITHUB_ACTIONS')=='true' and RUST.exists()
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),Vectors) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            models(server.server_port)
            contract(server.server_port)
            automatic_index(server.server_port)
        finally:
            server.shutdown()
