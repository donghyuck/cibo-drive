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

def native_startup(ctx):
    """Exercise the production entry points with no fixture flags or outbound routes."""
    schema=ctx['schema']
    assert re.fullmatch('bench_[0-9a-f]{32}',schema)
    dump=db('pg_dump','-U','cibo','-Fc','--schema',schema,'cibo')
    pg_image=docker('inspect','-f','{{.Image}}',docker('compose','ps','-q','db'))
    with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as cleanup:
        def command(*args):
            subprocess.run(['openssl',*args],cwd=directory,check=True,stderr=subprocess.PIPE)
        command('req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=isolated-ca',
                '-addext','basicConstraints=critical,CA:TRUE','-keyout','ca.key','-out','ca.pem')
        command('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=pgtest',
                '-keyout','server.key','-out','server.csr')
        Path(directory,'ext').write_text('subjectAltName=DNS:pgtest\nextendedKeyUsage=serverAuth\n')
        command('x509','-req','-in','server.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial',
                '-days','1','-extfile','ext','-out','server.pem')
        os.chmod(Path(directory,'ca.pem'),0o644)
        network=docker('network','create','--internal','native-'+schema)
        cleanup.callback(docker,'network','rm',network)
        password=secrets.token_hex(24)
        pg=docker('run','-d','--network',network,'--network-alias','pgtest',
                  '-e','POSTGRES_PASSWORD='+password,'-e','POSTGRES_USER=cibo','--entrypoint','sh',
                  '-v',directory+'/server.key:/server.key:ro','-v',directory+'/server.pem:/server.pem:ro',
                  pg_image,'-ec','cp /server.key /tmp/server.key && chown postgres /tmp/server.key && '
                  'chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on '
                  '-c ssl_key_file=/tmp/server.key -c ssl_cert_file=/server.pem')
        cleanup.callback(docker,'rm','-fv',pg)
        for _ in range(60):
            if subprocess.call(['docker','exec',pg,'pg_isready','-q','-h','127.0.0.1','-U','cibo'])==0:break
            time.sleep(.25)
        else:raise RuntimeError('isolated TLS database did not start')
        # Cluster roles aren't part of a schema dump. Mirror the clean restore
        # bootstrap before restoring policies. This cluster is disposable.
        docker('exec',pg,'psql','-U','cibo','-v','ON_ERROR_STOP=1','-c',
               'CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS; '
               'GRANT cibo_drive_scoped TO cibo WITH SET TRUE')
        subprocess.run(['docker','exec','-i',pg,'pg_restore','--exit-on-error','-U','cibo','-d','cibo'],input=dump,check=True)
        def query(sql):
            return docker('exec',pg,'psql','-U','cibo','-At','-v','ON_ERROR_STOP=1','-c',sql)
        query('ALTER DATABASE cibo SET search_path='+schema+',public')
        env=dict(DATABASE_URL='postgres://cibo:'+password+'@pgtest/cibo?sslmode=verify-full&sslrootcert=/ca.pem',
                 CIBO_WEB_ORIGIN=SITE,CIBO_MASTER_GOOGLE_SUB='isolated',GOOGLE_CLIENT_ID='isolated',
                 S3_ENDPOINT='https://objects.invalid',S3_BUCKET='test',S3_ACCESS_KEY_ID='test',
                 S3_SECRET_ACCESS_KEY='test',CIBO_STORAGE_MASTER_KEY=secrets.token_hex(32))
        envargs=[arg for k,v in env.items() for arg in ('-e',k+'='+v)]
        for mode,limit in [('--serve','232m'),('--extract','256m')]:
            cid=docker('create','--network',network,'--memory',limit,'--cpus','1',
                       '-v',directory+'/ca.pem:/ca.pem:ro',*envargs,IMAGE,mode)
            cleanup.callback(docker,'rm','-fv',cid)
            # Same startup gate as deploy/api-release.py, no duplicate indexing.
            Path(directory,'hold').touch()
            docker('cp',directory+'/hold',cid+':/app/.cibo-background-hold')
            docker('start',cid)
            for _ in range(40):
                assert docker('inspect','-f','{{.State.Running}}',cid)=='true',mode
                if query("SELECT count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid) WHERE ssl AND application_name='cibo-rust-api'")!='0':break
                time.sleep(.25)
            else:raise RuntimeError('no verified TLS session for '+mode)
            if mode=='--serve':
                for _ in range(25):
                    if subprocess.call(['docker','exec',cid,'cibo-rust-api','--healthcheck'])==0:break
                    time.sleep(.2)
                else:raise RuntimeError('standalone healthcheck failed')
            else:
                time.sleep(1)  # let the worker enter its held poll and register SIGTERM
            docker('stop','-t','12',cid)
            assert docker('inspect','-f','{{.State.ExitCode}} {{.State.OOMKilled}}',cid)=='0 false',mode
        print('STANDALONE MATCH production API and extraction startup with verified TLS and background hold',flush=True)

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

        native_startup(ctx)
        import standalone
        standalone.test(seed,service,candidate,settings,db,docker,IMAGE)

if __name__=='__main__':
    run()
