"""Disposable Node -> Rust -> Node cutovers, a failed cutover and SQL restore.
All requests, databases, objects and credentials belong to this Linux CI job.
"""
import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import urllib.request
import urllib.parse
from compare import Client, docker, seed, service, MIB

IMAGE='cibo-standalone:isolated'
SITE='https://drive.example.invalid'

class Candidate(Client):
    def call(self,path,*args,**kwargs):
        kwargs.setdefault('Origin',SITE)
        return super().call(path,*args,**kwargs)

@contextlib.contextmanager
def candidate(ctx, settings, database='cibo',worker=False):
    assert re.fullmatch('bench_[0-9a-f]{32}',ctx['schema'])
    assert database=='cibo' or database==ctx['schema']
    database_url=next(x.split('=',1)[1] for x in Path('.env').read_text().splitlines() if x.startswith('DATABASE_URL='))
    url=urllib.parse.urlsplit(database_url)
    assert url.hostname=='127.0.0.1' and url.path=='/cibo'
    with tempfile.NamedTemporaryFile(mode='w') as env:
        env.write('DATABASE_URL='+url._replace(path='/'+database).geturl()+'\n')
        if ctx.get('secondary'):
            for line in Path('.env').read_text().splitlines():
                if line.startswith('S3_') and not line.startswith('S3_BUCKET='):
                    env.write('CIBO_STORAGE_91_'+line+'\n')
            env.write('CIBO_STORAGE_91_S3_BUCKET='+ctx['secondary']+'\n')
        env.flush()
        memory='256m' if worker else '232m'
        cid=docker('run','--detach','--network','host','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=64m',
            '--memory',memory,'--memory-swap',memory,'--cpus','1','--cap-drop','ALL','--security-opt','no-new-privileges',
            '--env-file','.env','--env-file',env.name,'-e','CIBO_WEB_ORIGIN='+SITE,'-e','GOOGLE_CLIENT_ID=rehearsal',
            '-e','CIBO_MASTER_GOOGLE_SUB=admin','-e','CIBO_FIXTURE=isolated','-e','CIBO_SCHEMA='+ctx['schema'],
            '-e','CIBO_BACKUP_SETTINGS_DIR=/settings','-v',settings+':/settings',IMAGE,'--rehearse-extract' if worker else '--rehearse')
    try:
        if worker:
            assert docker('inspect','-f','{{.HostConfig.Memory}}',cid)==str(256*MIB)
            yield cid
            docker('stop','-t','12',cid)
            assert docker('inspect','-f','{{.State.ExitCode}} {{.State.OOMKilled}}',cid)=='0 false'
            return
        for _ in range(120):
            base=next((x[6:] for x in docker('logs',cid).splitlines() if x.startswith('READY ')),None)
            if base:
                break
            assert docker('inspect','-f','{{.State.Running}}',cid)=='true'
            time.sleep(.1)
        assert base and base.startswith('http://127.0.0.1:')
        assert docker('inspect','-f','{{.HostConfig.Memory}}',cid)==str(232*MIB)
        assert docker('inspect','-f','{{.HostConfig.NanoCpus}}',cid)=='1000000000'
        docker('exec',cid,'sh','-ec','! command -v node && test "$(cat /proc/1/comm)" = cibo-rust-api')
        with urllib.request.urlopen(base[:-4]+'healthz',timeout=5) as response:
            assert response.read()==b'ok'
        with urllib.request.urlopen(base[:-4]+'.well-known/oauth-authorization-server',timeout=5) as response:
            discovery=json.load(response)
            assert discovery['issuer']==SITE and discovery['token_endpoint']==SITE+'/api/oauth/token'
        c=Candidate(base,ctx)
        assert json.loads(c.call('config'))['clientId']=='rehearsal'
        c.call('login',{'credential':'invalid'},403,Origin='https://different.example.invalid')
        yield c
        docker('stop','-t','12',cid)
        assert docker('inspect','-f','{{.State.ExitCode}} {{.State.OOMKilled}}',cid)=='0 false'
    finally:
        docker('rm','-f',cid)

def db(*args,data=None):
    return subprocess.run(['docker','compose','exec','-T','db',*args],input=data,
                          stdout=subprocess.PIPE,check=True).stdout

def backup(ctx):
    # Restore into a new database in the fixture cluster. Never drop the source.
    name=ctx['schema']
    assert re.fullmatch('bench_[0-9a-f]{32}',name)
    dump=db('pg_dump','-U','cibo','-Fc','--schema',name,'cibo')
    assert dump.startswith(b'PGDMP')
    db('createdb','-U','cibo',name)
    db('pg_restore','-U','cibo','--exit-on-error','--single-transaction','-d',name,data=dump)
    return name

def files(client,items):
    assert json.loads(client.call('me'))==client.ctx['actor']
    client.call('me',Cookie=client.ctx['expired'],status=401)
    for name,entry,content in items:
        client.verify(entry,content)
        for mode in ('web','mcp'):
            assert client.search(mode,name)[0]['id']==entry['id']

def run():
    assert os.environ.get('GITHUB_ACTIONS')=='true'
    subprocess.run(['bash','deploy/build-standalone.sh',IMAGE],check=True)
    blocked=subprocess.run(['docker','run','--rm','--network','none','-e','CIBO_FIXTURE=isolated',IMAGE],
                           stderr=subprocess.PIPE,timeout=10)
    assert blocked.returncode!=0 and b'test configuration in standalone mode' in blocked.stderr
    ctx=seed()
    items=[]
    with tempfile.TemporaryDirectory() as settings:
        os.chmod(settings,0o777)
        for i in range(3):
            with service('node',ctx) as (node,_,_):
                name='prior'+str(i)+'.txt'
                content=secrets.token_bytes(32768)
                items.append((name,json.loads(node.upload(name,content)),content))
                files(node,items)
            with candidate(ctx,settings) as rust:
                files(rust,items)
                name='candidate'+str(i)+'.txt'
                content=secrets.token_bytes(65536)
                items.append((name,json.loads(rust.upload(name,content)),content))
                files(rust,items)
                auth=dict(Cookie=ctx['admin'])
                path='admin/backup'
                rust.call(path,status=403)
                if i==0:
                    policy=dict(enabled=False,frequency='weekly',weekday=3,time='04:15',retentionDays=7)
                    rust.call(path,dict(policy,time='24:00'),400,**auth)
                    rust.call(path,policy,204,**auth)
                    for _ in range(2):
                        rust.call(path+'/run',{},204,**auth)
                    assert Path(settings,'requested').is_file()
                assert json.loads(rust.call(path,**auth))['settings']['retentionDays']==7
            with service('node',ctx) as (back,_,_):
                files(back,items)
                back.upload(name,content,409)
            print('STANDALONE ROLLBACK',i+1,'sessions, MCP, original bytes, hash, duplicate, policy',flush=True)
        restored=backup(ctx)
        with candidate(ctx,settings,restored) as rust:
            files(rust,items)
        print('STANDALONE RESTORE new PostgreSQL database, retained bucket, all six file hashes',flush=True)

        import standalone
        standalone.test(seed,service,candidate,settings,db,docker,IMAGE)

if __name__=='__main__':
    run()
