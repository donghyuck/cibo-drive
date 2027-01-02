"""Exercise the deployed read router and its fallback against an isolated schema."""
import json
import subprocess
import time
import urllib.request
from compare import seed, service, docker

ctx=seed()
with service('node',ctx) as (node,_,_),service('reads',ctx) as (client,group,_):
    def check(path,cookie,runtime):
        req=urllib.request.Request(client.base+path,headers={'Cookie':cookie})
        with urllib.request.urlopen(req,timeout=5) as response:
            assert response.headers.get('X-Cibo-Runtime')==runtime,(path,runtime)
            assert json.load(response)==json.loads(node.call(path,Cookie=cookie)),path
    for _ in range(60):
        with urllib.request.urlopen(client.base+'config',timeout=5) as response:
            if response.headers.get('X-Cibo-Runtime')=='rust':
                break
        time.sleep(.1)
    check('config','','rust')
    check('config?probe=1','',None)
    for key in ('keywords','document-types','storage-roots','upload-policy'):
        check(key,ctx['member'],'rust')
        client.call(key,Cookie=ctx['expired'],status=401)
    client.call('team/storage',Cookie=ctx['admin'],status=403)
    subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],ctx['root'],ctx['actor']['id'],'membership'],check=True)
    for path in ['admin/storage','team/storage','document-types','storage-roots','upload-policy','keywords']:
        print("READ CHECK",path,flush=True)
        check(path,ctx['admin'],'rust')
        client.call(path,Cookie='',status=401)
    client.call('admin/storage',status=403)
    client.call('admin/storage',Cookie=ctx['admin'],status=403,**{'X-Cibo-Team':'999'})
    client.call('admin/backup',status=503,Cookie=ctx['admin'])
    # Verify that mounting read middleware has not intercepted writes.
    client.call('admin/storage/1/write-state',dict(paused=False),status=204,Cookie=ctx['admin'])
    docker('exec',client.cid,'node','-e',"""const fs=require('node:fs');
    const pid=fs.readdirSync('/proc').find(x=>/^\\d+$/.test(x)&&fs.readFileSync('/proc/'+x+'/comm','utf8').trim()==='cibo-rust-api');
    if (!pid) throw Error('no worker'); process.kill(+pid,'SIGTERM')""")
    check('config','',None)
    check('admin/storage',ctx['admin'],None)
    print('READ WORKER MATCH, auth, fallback and write bypass, peak MiB',int((group/'memory.peak').read_text())/2**20)
