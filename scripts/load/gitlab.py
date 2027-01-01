"""Synthetic GitLab v4 endpoints. Disposable schema, no external requests."""
import base64
import hashlib
import http.server
import json
import os
import subprocess
import threading
from urllib.parse import urlsplit,unquote
from compare import service,seed,RUST


class GitLab(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_GET(self):
        path=unquote(urlsplit(self.path).path)
        if path in ['/api/v4/user','/api/v4/personal_access_tokens/self','/api/v4/projects','/api/v4/projects/7']:
            token=self.headers.get('PRIVATE-TOKEN')
            assert token in ('fixture-only','excess-scope',None)
            project=dict(id=7,path_with_namespace='team/atlas',default_branch='main')
            data=json.dumps({'/api/v4/user':dict(id=9,username='reader'),
                '/api/v4/personal_access_tokens/self':dict(scopes=['read_api'] if token=='fixture-only' else ['api']),
                '/api/v4/projects':[project],'/api/v4/projects/7':project}[path]).encode()
            self.send_response(200)
            self.send_header('Content-Length',str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        assert path.startswith('/api/v4/projects/7/')
        tail=path.split('/projects/7/')[1]
        if tail=='repository/files/docs/import.txt/raw':
            data=b"verified git import"
            self.send_response(200)
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if tail=='repository/files/docs/readme.txt':
            data='파일 내용'.encode()
            body=dict(file_path='docs/readme.txt',size=len(data),encoding='base64',
                      content=base64.b64encode(data).decode(),content_sha256=hashlib.sha256(data).hexdigest())
        elif tail=='issues':
            body=[dict(iid=1,title='Pilot',description='Issue text',author=dict(name='tester',email='private@example.invalid'))]
        elif tail=='repository/tree':
            body=[dict(path='docs',type='tree',name='docs')]
        elif tail.endswith('/test_report_summary'):
            body=dict(total=dict(count=5 if '/8/' in tail else 4,success=2,failed=1,skipped=1,error=0))
        elif tail.startswith('pipelines/'):
            n=int(tail.split('/')[1])
            body=dict(id=n,project_id=7,sha='b'*40,status='running' if n==9 else 'failed')
        else:
            self.send_error(404)
            return
        data=json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def test(port):
    ctx=dict(seed(),gitlab=port)
    def setup(action):
        return subprocess.check_output(['node','--env-file=.env','scripts/load/gitlab.mjs',
            ctx['schema'],ctx['actor']['id'],action],text=True).strip()
    binding,connection=setup('create').split()
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        def invoke(c,name,args):
            return c.rpc('tools/call',dict(name=name,arguments=args))['structuredContent']
        for kind,params in [('issues',{}),('tree',{}),('file',{'path':'docs/readme.txt'}),('pipeline',{'iid':7})]:
            args=dict(bindingId=binding,kind=kind,**params)
            ref=invoke(node,'read_gitlab_project',args)
            assert ref['items'] and 'private@example.invalid' not in str(ref)
            if kind=='file':
                assert ref['items'][0]['text']=='파일 내용'
            assert ref==invoke(rust,'read_gitlab_project',args)==json.loads(node.call('gitlab/read',args))==json.loads(rust.call('gitlab/read',args))
            print('GITLAB MATCH',kind,flush=True)
        browse=dict(provider="gitlab",id=binding,page=1,directory="")
        assert json.loads(rust.call("repository-import/list",browse))["items"][0]["folder"]
        data=b"verified git import"
        blob=hashlib.sha1(b"blob "+str(len(data)).encode()+bytes([0])+data).hexdigest()
        selection=dict(provider="gitlab",id=binding,path="docs/import.txt",parent=ctx["root"],version=blob,size=None)
        rust.call("repository-import/file",dict(selection,version="0"*40),409)
        imported=json.loads(rust.call("repository-import/file",selection,201))
        node.verify(imported,data)
        print("GITLAB IMPORT MATCH stale blob and binary integrity",flush=True)
        ci=dict(project='atlas',pipelineIds=[7,8,9,7])
        ref=invoke(node,'inspect_gitlab_ci',ci)
        assert [p['ci']['state'] for p in ref['pipelines']]==['reported','lookup_failed','pending'],ref
        assert ref==invoke(rust,'inspect_gitlab_ci',ci)
        setup('revoke')
        for c in [node,rust]:
            assert c.rpc('tools/call',dict(name='read_gitlab_project',arguments=args),expect_error=True)['isError']
        for path in ['gitlab/projects/'+binding,'gitlab/connections/'+connection]:
            rust.call(path,status=204,method='DELETE')
            node.call(path,status=404,method='DELETE')
        origin='https://gitlab.example.invalid'
        assert json.loads(rust.call('gitlab/probe',dict(origin=origin)))['reachable']
        rust.call('gitlab/probe',dict(origin='https://other.invalid'),403)
        rust.call('gitlab/connections',dict(origin=origin,token='excess-scope'),403)
        account=json.loads(rust.call('gitlab/connections',dict(origin=origin,token='fixture-only')))
        query=dict(connectionId=account['id'])
        assert json.loads(rust.call('gitlab/discover',query))['items'][0]['path_with_namespace']=='team/atlas'
        link=json.loads(rust.call('gitlab/projects',dict(**query,projectId=7)))
        rust.call('gitlab/projects/'+link['id'],dict(labels=[],reviewEnabled=True),method='PUT')
        args=dict(bindingId=link['id'],kind='issues')
        assert invoke(node,'read_gitlab_project',args)==invoke(rust,'read_gitlab_project',args)
        print('GITLAB MATCH pipeline identity, totals, pending and revocation',flush=True)


if __name__=='__main__':
    assert os.getenv('GITHUB_ACTIONS')=='true' and RUST.exists()
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),GitLab) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            test(server.server_port)
        finally:
            server.shutdown()
