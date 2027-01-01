"""Run with CIBO_TEST_WEB and CIBO_TEST_NODE pointing to local images."""
import concurrent.futures
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import urllib.request
import uuid

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('release', here.parent / 'api-release.py')
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
project = 'test-' + uuid.uuid4().hex[:10]
tmp = tempfile.TemporaryDirectory()
os.chdir(tmp.name)
os.environ.update(COMPOSE_PROJECT_NAME=project, COMPOSE_FILE='compose.yml',
                  API_IMAGE=project + ':old')
Path('compose.yml').write_text('''
services:
  web:
    image: ${CIBO_TEST_WEB}
    environment:
      SITE_ADDRESS: ":80"
    ports: ["127.0.0.1::80"]
    mem_limit: 64m
    volumes: ["config:/config"]
  api: &api
    image: ${API_IMAGE}
    mem_limit: 288m
    restart: unless-stopped
  api-green:
    <<: *api
    profiles: [rollout]
volumes:
  config:
''')
Path('.dockerignore').write_text('*.tar\n')
Path('background-start.mjs').write_bytes(
    (here.parents[1] / 'apps/api/dist/background-start.js').read_bytes())
Path('slot.cjs').write_bytes((here / 'slot.cjs').read_bytes())
# The runner uses umask 077. The base image runs as node, while Docker
# copies these non-secret test files as root.
Path('Dockerfile').write_text('FROM ${BASE}\nCOPY --chmod=0444 slot.cjs background-start.mjs version /\nENTRYPOINT ["node","/slot.cjs"]\n'.replace('${BASE}',os.environ['CIBO_TEST_NODE']))
arch = r.run('docker','image','inspect','--format','{{.Architecture}}',os.environ['CIBO_TEST_NODE'])
versions = ('old','new','bad')
artifacts = {}
samples = []
running = True


def get(path='/api/config', *, details=False):
    req = urllib.request.Request(origin + path, headers={'Cookie':'sid=unchanged'})
    with urllib.request.urlopen(req,timeout=7) as response:
        body = json.load(response)
        assert body['session'] == 'sid=unchanged'
        return body if details else body['version']


def monitor():
    while running:
        try:
            samples.append(get())
        except Exception as e:
            samples.append(str(e))
        time.sleep(.04)


class Options:
    bootstrap = True
    drain = 1
    wait = 6


def change(version, expected, fail=False, check=None, memory=400, corrupt=False):
    o = Options()
    o.origin, o.rollback, o.check = origin, version is None, check
    if version:
        o.archive, o.image_id, o.sha256 = artifacts[version]
        if corrupt == 'id':
            o.image_id = 'sha256:' + '0' * 64
        elif corrupt:
            o.sha256 = '0' * 64
    # Exercise the real guard and import checks with the same memory source.
    r.free_memory = memory if callable(memory) else lambda: memory
    r.memory_pressure = lambda: False
    try:
        r.deploy(o)
    except (ValueError,RuntimeError,subprocess.CalledProcessError) as exc:
        print('Caught',exc)
        if isinstance(fail,str):
            assert fail in str(exc), exc
        if not fail:
            raise
    else:
        assert not fail
    assert get() == expected
    for _ in range(30):
        if get(details=True)['started'] == 1:
            break
        time.sleep(.1)
    assert get(details=True)['started'] == 1
    assert sum(bool(r.compose('ps','-q',slot)) for slot in r.SLOTS) == 1


try:
    for v in versions:
        Path('version').write_text(v)
        r.run('docker','build','--platform=linux/'+arch,'--network=none','-q','-t',project+':'+v,'.')
        if v != 'old':
            tag = project + ':' + v
            image = r.run('docker','image','inspect','--format','{{.Id}}',tag)
            archive = v + '.tar'
            r.run('docker','image','save','-o',archive,image)
            with open(archive,'rb') as f:
                digest = hashlib.file_digest(f,'sha256').hexdigest()
            artifacts[v] = archive, image, digest
            r.run('docker','image','rm',tag)
    r.compose('up','-d','web','api')
    origin = 'http://' + r.compose('port','web','80')
    for i in range(45):
        try:
            if get() == 'old':
                break
        except Exception:
            time.sleep(.4)
    else:
        print(r.compose('logs','--tail','30','web','api'))
        raise RuntimeError('Initial API slot did not become ready')
    assert get() == 'old'
    original = Path('compose.yml').read_text()
    try:
        Path('compose.yml').write_text(original.replace('profiles: [rollout]', 'profiles: [rollout]\n    mem_limit: 512m'))
        change('new','old','slot settings')
    finally:
        Path('compose.yml').write_text(original)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        watcher = pool.submit(monitor)
        try:
            change('new','old','Insufficient memory',memory=r.ADMISSION-1)
            # The non-default slot needs 288 MiB plus the 96 MiB reserve.
            change('new','old','Insufficient memory',memory=383)
            change('new','old','checksum mismatch',corrupt=True)
            change('new','old','image ID mismatch',corrupt='id')
            assert not r.container('api-green')
            change('bad','old','did not become ready')
            change('new','old',True,check='/usr/bin/false')
            assert 'new' in samples
            # A memory drop once traffic actually reaches the new version
            # must restore the old route before stopping the new container.
            def after_switch():
                response = get(details=True)
                if response['version'] == 'new':
                    assert response['started'] == 0
                    return r.RESERVE-1
                return 400
            change('new','old','Insufficient memory',memory=after_switch)
            slow = pool.submit(get,'/api/slow')
            change('new','new')
            assert slow.result() == 'old'
            change('bad','new',True)
            for archive, _, _ in artifacts.values():
                os.remove(archive)
            # Recreating a previous image and starting a retained container
            # must both wait for retirement of the serving process.
            def overlap(target):
                def check():
                    response = get(details=True)
                    if response['version'] == target:
                        assert response['started'] == 0
                    return 400
                return check
            change(None,'old',memory=overlap('old'))
            change(None,'new',memory=overlap('new'))
        finally:
            running = False
            watcher.result()
    print({v:samples.count(v) for v in set(samples)})
    assert set(samples) == {'old','new'}
finally:
    r.compose('down','-v')
    subprocess.run(['docker','image','rm',project+'-release:api',project+'-release:api-green',project+':old'])
    tmp.cleanup()
