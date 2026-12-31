"""Run the actual API pair, Caddy and probe in one 1 GiB cgroup."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import threading
import time
from urllib.request import urlopen, Request

cg = Path('/sys/fs/cgroup')
assert (cg/'memory.max').read_text().strip() == str(1024**3)
policy = runpy.run_path('/release.py')
assert (policy['ADMISSION'],policy['RESERVE']) == (328,96)
hold = Path(policy['HOLD'])
os.environ.update(NODE_OPTIONS='--max-old-space-size=112', CIBO_INLINE_EXTRACTION='false',
                  S3_ENDPOINT='http://localhost:9000', S3_BUCKET='fixture',
                  S3_ACCESS_KEY_ID='fixture', S3_SECRET_ACCESS_KEY='fixture',
                  CIBO_EMBED_MODEL='fixture', CIBO_EMBED_URL='https://invalid.test/embed')
ports = {'old':4001, 'rejected':4002, 'new':4003, 'restored':4004}
samples = []
stop = threading.Event()


def request(port):
    with urlopen(f'http://127.0.0.1:{port}/api/config',timeout=3) as response:
        return json.load(response)['clientId']


def monitor():
    while not stop.is_set():
        try:
            samples.append(request(8080))
        except Exception as e:
            samples.append(str(e))
        stop.wait(.05)


def launch(name):
    candidate = name in ('rejected','new')
    if candidate:
        hold.touch()
    port = ports[name]
    env = dict(os.environ, GOOGLE_CLIENT_ID=name, CIBO_API_PORT=str(port),
               DATABASE_URL='postgres://postgres@db/postgres?application_name='+name)
    package = 'candidate' if candidate else 'api'
    proc = subprocess.Popen(['node',f'apps/{package}/dist/index.js'],env=env)
    for _ in range(180):
        assert proc.poll() is None, name
        try:
            if request(port)==name:
                return proc
        except OSError:
            time.sleep(.25)
    raise RuntimeError(name+' startup timeout')


def route(name):
    config = ':8080 {\n reverse_proxy 127.0.0.1:%s\n}\n' % ports[name]
    with urlopen(Request('http://127.0.0.1:2019/load',data=config.encode(),
                         headers={'Content-Type':'text/caddyfile'}),timeout=10):
        pass
    assert request(8080) == name
    time.sleep(1.5)


def retire(process):
    process.terminate()
    assert process.wait(timeout=15)==0


old = launch('old')
proxy = subprocess.Popen(['caddy','run'],stderr=subprocess.DEVNULL)
for _ in range(60):
    try:
        with urlopen('http://127.0.0.1:2019/config/',timeout=1):
            break
    except OSError:
        time.sleep(.2)
route('old')
thread = threading.Thread(target=monitor,daemon=True)
thread.start()
new = launch('new')
route('new')
retire(old)
print('ACTIVATE',time.time())
hold.unlink()
time.sleep(4)
restored = launch('restored')
route('restored')
retire(new)
print('Normal peak bytes', (cg/'memory.peak').read_text().strip())
# Force a real post-switch admission failure in the same disposable cgroup.
failed = launch('rejected')
route('rejected')
free = policy['available']()
assert free >= policy['RESERVE']
pressure = bytearray((free - 80) * 1024**2)
try:
    policy['guard'](policy['RESERVE'])
except RuntimeError as exc:
    assert 'Insufficient memory' in str(exc)
    route('restored')
else:
    raise AssertionError('Expected real memory pressure to block promotion')
finally:
    del pressure
retire(failed)
hold.unlink()
assert request(8080) == 'restored'
stop.set()
thread.join()
print('requests',len(samples),{k:samples.count(k) for k in set(samples)})
print('peak bytes',(cg/'memory.peak').read_text().strip())
print((cg/'memory.events').read_text())
assert set(samples)==set(ports)
assert 'oom_kill 0' in (cg/'memory.events').read_text()
retire(restored)
proxy.terminate()
