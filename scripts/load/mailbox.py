"""IMAP PREAUTH fixture confined to an ephemeral loopback socket."""
import base64
import http.server
import json
import os
import socketserver
import subprocess
import threading
from compare import seed,service,RUST

PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
HEADER=('From: sender@example.invalid\r\nTo: reader@example.invalid\r\nSubject: Pilot\r\n'
        'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="part"\r\n\r\n').encode()
RAW=HEADER+('--part\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nPilot body\r\n'
    '--part\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename="plot.png"\r\n'
    'Content-Transfer-Encoding: base64\r\n\r\n'+PNG+'\r\n--part--\r\n').encode()


class Source(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path=='/source'
        self.send_response(200)
        self.send_header('Content-Length',str(len(RAW)))
        self.end_headers()
        self.wfile.write(RAW)


class Imap(socketserver.StreamRequestHandler):
    def handle(self):
        self.wfile.write(b'* PREAUTH test\r\n')
        for command in self.rfile:
            tag,cmd=command.decode().strip().split(' ',1)
            if cmd=='LIST "" "*"':
                result=b'* LIST () "/" "INBOX"\r\n* LIST (\\Noselect) "/" "Archive"\r\n'
            elif cmd=='EXAMINE "INBOX"':
                result=b'* OK [UIDVALIDITY 37] current\r\n'
            elif cmd.startswith('UID SEARCH '):
                result=b'* SEARCH 3\r\n' if 'TEXT "Pilot"' in cmd else b'* SEARCH\r\n'
            elif cmd.startswith('UID FETCH 3 '):
                assert 'BODY.PEEK[' in cmd
                section='HEADER' if '[HEADER]' in cmd else ''
                data=HEADER if section else RAW
                result=('* 1 FETCH (UID 3 BODY[%s] {%d}\r\n'%(section,len(data))).encode()+data+b')\r\n'
            else:
                raise AssertionError('Unexpected IMAP operation')
            self.wfile.write(result+tag.encode()+b' OK done\r\n')


def test(imap,source):
    ctx=dict(seed(),imap=imap,source=source)
    def setup(action):
        return subprocess.check_output(['node','--env-file=.env','scripts/load/mailbox.mjs',ctx['schema'],ctx['actor']['id'],action],text=True).strip()
    account=dict(connectionId=setup('create'))
    read=dict(account,uid=3,uidValidity='37')
    with service('node',ctx) as (node,_,_), service('rust',ctx) as (rust,_,_):
        def invoke(c,name,args,err=False):
            return c.rpc('tools/call',dict(name=name,arguments=args),expect_error=err)
        for name,op,args in [('list_mail_folders','folders',account),('search_mail','search',dict(account,query='Pilot')),
                             ('search_mail','search',dict(account,query='none')),('read_mail','read',read)]:
            ref=invoke(node,name,args)['structuredContent']
            actual=invoke(rust,name,args)['structuredContent']
            assert ref==actual,(ref,actual)
            for c in (node,rust):
                assert json.loads(c.call('personal-mail/'+op,args))==ref
            print('MAILBOX MATCH',name,flush=True)
        assert ref['text']=='Pilot body' and ref['attachments']==['plot.png'],ref
        att=dict(read,attachmentId=ref['attachmentFiles'][0]['attachmentId'])
        first,second=[invoke(c,'read_mail_attachment',att) for c in (node,rust)]
        assert first['structuredContent']==second['structuredContent']
        assert first['content'][-1]==second['content'][-1] and second['content'][-1]['data']==PNG
        setup('revoke')
        for c in (node,rust):
            invoke(c,'read_mail',dict(read,uidValidity='36'),True)
            invoke(c,'read_mail_attachment',att,True)
        print('MAILBOX MATCH image bytes, stale UIDVALIDITY and revoked grant',flush=True)


if __name__=='__main__':
    assert os.environ.get('GITHUB_ACTIONS')=='true' and RUST.exists()
    with socketserver.ThreadingTCPServer(('127.0.0.1',0),Imap) as imap, http.server.ThreadingHTTPServer(('127.0.0.1',0),Source) as src:
        for s in (imap,src):
            threading.Thread(target=s.serve_forever,daemon=True).start()
        try:
            test(imap.server_address[1],src.server_port)
        finally:
            imap.shutdown()
            src.shutdown()
