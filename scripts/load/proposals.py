"""Use Node's comparison and proposal logic as the reference. No remote writes."""
import http.server
import json
import os
import subprocess
import threading
from compare import seed,service,RUST


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_GET(self):
        assert self.path=='/snapshots/'+self.server.fixture['input']['bindingId']
        data=json.dumps(self.server.fixture['snapshot']).encode()
        self.send_response(200)
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        assert self.path=='/capture'
        item=json.loads(self.rfile.read(int(self.headers['content-length'])))
        delivery_id=item.pop('id')
        assert delivery_id not in self.server.deliveries
        assert item==dict(subject='Pilot',text='Local only',to=['nobody@example.invalid'],cc=[],bcc=[],**{'from':'robot@example.invalid'})
        self.server.deliveries.add(delivery_id)
        self.send_response(204)
        self.end_headers()


def test(server):
    ctx=dict(seed(),capture=server.server_port)
    def fixture(action):
        return subprocess.check_output(['node','--env-file=.env','scripts/load/proposals.mjs',ctx['schema'],ctx['actor']['id'],action],text=True)
    f=server.fixture=json.loads(fixture('create'))
    server.deliveries=set()
    ctx['token']=f['token']
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        for client in [node,rust]:
            def invoke(name,args,err=False):
                return client.rpc('tools/call',dict(name=name,arguments=args),expect_error=err).get('structuredContent')
            draft=invoke('prepare_mail_draft',dict(connectionId=f['mail'],mode='new',to=['nobody@example.invalid'],subject='Pilot',body='Local only'))
            send=dict(id=draft['id'],chatApprovalId=draft['chatApprovalId'])
            before=len(server.deliveries)
            invoke('send_approved_mail',dict(send,chatApprovalId='0'*64),True)
            assert len(server.deliveries)==before
            for i in range(2):
                assert invoke('send_approved_mail',send)==dict(id=draft['id'],state='accepted',rejected=[])
                assert len(server.deliveries)==before+1
            assert invoke('get_mail_draft_status',{'id':draft['id']})['state']=='accepted'
        uploaded=json.loads(node.upload('review.txt',b'verified bytes'))
        mail=dict(connectionId=f['mail'],mode='new',to=['nobody@example.invalid'],subject='Pilot',body='Local only',fileIds=[uploaded['id']])
        previews=[]
        for client in (node,rust):
            saved=json.loads(client.call('mail-drafts',mail,201))
            path='mail-drafts/'+saved['id']
            d=json.loads(client.call(path))
            previews.append([saved['files'],d['files']])
            assert d['files'][0]['id']==uploaded['id']
            send=dict(nonce=d['nonce'],action='send',confirm=True)
            before=len(server.deliveries)
            for _ in range(2):
                assert json.loads(client.call(path,send))['state']=='accepted'
                assert len(server.deliveries)==before+1
        assert previews[0]==previews[1],previews
        print('MAIL REVIEW MATCH attachment reference, confirmation, replay and local delivery',flush=True)
        print('CAPTURE MATCH invalid confirmation blocked and exactly one local delivery per runtime',flush=True)
        assert node.rpc('tools/call',dict(name='list_google_svn_bindings',arguments={}))['structuredContent']==invoke('list_google_svn_bindings',{})
        args=dict(bindingId=f['input']['bindingId'],focus=['PILOT'])
        review=invoke('review_google_svn_changes',args)
        assert review==f['review'],(review,f['review'])
        invoke('review_google_svn_changes',dict(args,offset=1,snapshot='0'*64),True)
        def stable(d):
            return {k:v for k,v in d.items() if k not in ('expiresAt','requestId','approvalUrl')}
        invoke('prepare_google_svn_commit',dict(f['input'],fileIds=['f1','f1']),True)
        prepared=invoke('prepare_google_svn_commit',f['input'])
        assert stable(prepared)==stable(f['prepared'])
        req=dict(requestId=prepared['requestId'])
        path='personal-drives/google-commit-requests/'+req['requestId']
        rust.call(path,status=404)
        approval=invoke('approve_google_svn_commit',req)
        assert stable(approval)==stable(f['approval']) and approval['approvalUrl'].endswith(req['requestId'])
        assert approval==invoke('approve_google_svn_commit',req)
        assert stable(json.loads(rust.call(path)))==stable(f['details'])
        assert stable(json.loads(rust.call(path,{'action':'reject'})))==stable(f['rejected'])
        assert stable(invoke('get_google_svn_commit_status',req))==stable(f['rejected'])
        fixture('revoke')
        invoke('get_google_svn_commit_status',req,True)
        svn,=json.loads(node.call('personal-svn'))['connections']
        rust.call('personal-svn/'+svn['id'],status=204,method='DELETE')
        assert not json.loads(node.call('personal-svn'))['connections']
        print('SVN MATCH comparison, snapshot, proposal, approval link, rejection and revocation',flush=True)


if __name__=='__main__':
    assert os.getenv('GITHUB_ACTIONS')=='true' and RUST.exists()
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),Provider) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            test(server)
        finally:
            server.shutdown()
