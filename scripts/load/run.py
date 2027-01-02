"""Exercise fresh, disposable API containers against local development storage."""
import concurrent.futures, hashlib, json, os, subprocess, time, urllib.request, uuid
from pathlib import Path

def docker(*args):
    return subprocess.check_output(['docker',*args], text=True).strip()

def run(label, folder, count, rounds=1):
    cid=docker('run','-d','--network','host','--memory','232m','--memory-swap','232m','--cpus','1',
        '--env-file','.env','-e','CIBO_FIXTURE=isolated','-e','NODE_OPTIONS=--max-old-space-size=112',
        '-v',str(Path(folder).resolve())+':/app:ro','-v',str(Path('node_modules').resolve())+':/app/node_modules:ro',
        '-v',str(Path('scripts/load').resolve())+':/app/scripts/load:ro','-v',str(Path('apps/api/compat').resolve())+':/app/apps/api/compat:ro','-w','/app','node:24-bookworm-slim','node','apps/api/compat/server.mjs')
    try:
        for _ in range(60):
            lines=docker('logs',cid).splitlines()
            ready=next((x for x in lines if x.startswith('READY ')),None)
            if ready: break
            if docker('inspect','-f','{{.State.Running}}',cid)!='true': break
            time.sleep(.5)
        if not ready: raise RuntimeError('Fixture startup failed')
        ctx=json.loads(ready[6:])
        def transfer(i):
            data=bytes([i+1])*(35*1024**2)
            headers={'Origin':'http://127.0.0.1:3000','Cookie':ctx['member'],'Content-Type':'application/octet-stream'}
            def request(path,body=None):
                return urllib.request.urlopen(urllib.request.Request(ctx['base']+path,body,headers),timeout=95)
            start=time.monotonic()
            try:
                with request('files?parent='+ctx['root']+'&name='+str(i)+'.txt',data) as res:
                    saved=json.load(res)
                digest=hashlib.sha256(data).hexdigest()
                with request('files/'+saved['id']) as res:
                    actual=hashlib.sha256(res.read()).hexdigest()
                if saved['sha256']!=digest or digest!=actual: return 'hash mismatch'
                return round(time.monotonic()-start,3)
            except Exception as e: return str(e)[:70]
        time.sleep(.3)
        with concurrent.futures.ThreadPoolExecutor(count) as pool:
            results=[]
            for r in range(rounds):
                batch=list(pool.map(transfer,range(r*count,(r+1)*count)))
                results.extend(batch)
                if rounds>1:
                    time.sleep(1)
                    sample=[json.loads(x[7:]) for x in docker('logs',cid).splitlines() if x.startswith('SAMPLE ')][-1]
                    print('ROUND',r+1,'RSS/buffers/cgroup peak MiB',[round(x/2**20,1) for x in sample],flush=True)
                if not all(isinstance(x,float) for x in batch): break
        time.sleep(.3)
        samples=[json.loads(x[7:]) for x in docker('logs',cid).splitlines() if x.startswith('SAMPLE ')]
        oom=docker('inspect','-f','{{.State.OOMKilled}}',cid)
        print('BENCH',label,count,'seconds',results,'oom',oom,'idle/peak RSS, buffers, cgroup MiB',
            [round(x/2**20,1) for x in [samples[0][0],*map(max,zip(*samples))]],flush=True)
        return all(isinstance(x,float) for x in results) and oom=='false'
    finally: docker('rm','-f',cid)

if __name__=='__main__':
    if os.getenv('GITHUB_ACTIONS')!='true': raise SystemExit('Use disposable runner only')
    passed=True
    for n in (1,3,5):
        run('baseline',os.environ['BASE_DIR'],n)
        passed=run('candidate','.',n) and passed
    passed=run('repeat','.',5,5) and passed
    if not passed: raise SystemExit('Candidate transfer failed')
