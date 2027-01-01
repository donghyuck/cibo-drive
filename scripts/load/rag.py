"""Drive both implementations through identical OpenAI-format local embeddings."""
import http.server
import threading
import subprocess
import json
import os
from compare import seed, service, RUST


class Vectors(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == '/v1/embeddings'
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        assert body['model']=='fixture'
        query, = body['input']
        vector = [0,1,0] if 'April' in query else [1,0,0]
        data = json.dumps(dict(model='fixture', data=[dict(index=0,embedding=vector)])).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def contract(port):
    ctx = dict(seed(),port=port)
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        record=json.loads(node.upload('rag.txt',b'fixture'))
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],
                        record['id'],ctx['actor']['id'],'index'],check=True)
        def catalog(c):
            return {t['name']:t for t in c.rpc('tools/list',{})['tools']}
        a,b=catalog(node),catalog(rust)
        assert b['search_passages']==a['search_passages']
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
        rust.call('search/passages',{'question':'April'},401,Cookie='')
        rust.call('search/passages',{'question':'April'},403,**{'X-Cibo-Team':'999'})


if __name__=='__main__':
    assert os.getenv('GITHUB_ACTIONS')=='true' and RUST.exists()
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),Vectors) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            contract(server.server_port)
        finally:
            server.shutdown()
