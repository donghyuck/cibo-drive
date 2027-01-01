"""Five simultaneous reads each second, fresh schema per API and no provider traffic."""
from compare import service, seed, metric, rss, MIB, summary, RUST, measurement
import concurrent.futures as futures
import time
import json
import os


def soak(kind):
    with service(kind, seed()) as (client, group, proc):
        data = b'comparison' * 4096
        saved = json.loads(client.upload('soak.txt', data))
        def request(i):
            start = time.monotonic()
            if i == 0:
                assert json.loads(client.call('me')) == client.ctx['actor']
            elif i <= 2:
                assert client.search('web' if i == 1 else 'mcp', 'soak.txt')[0]['id'] == saved['id']
            else:
                client.verify(saved, data)
            return (time.monotonic() - start) * 1000

        latencies = []
        samples = []
        with futures.ThreadPoolExecutor(5) as pool:
            start = time.monotonic()
            for wave in range(300):
                latencies.extend(pool.map(request, range(5)))
                if wave % 30 == 29:
                    samples.append(round(rss(proc), 1))
                time.sleep(max(0, start + wave + 1 - time.monotonic()))
        oom = metric(group, 'memory.events', 'oom_kill')
        print('SOAK',kind,json.dumps(dict(summary(latencies),rss=samples,oom=oom,
            peak=round(int((group/'memory.peak').read_text())/MIB,1))),flush=True)
        measurement('soak',kind,0,dict(summary(latencies),oom=oom,
            peak=round(int((group/'memory.peak').read_text())/MIB,1)))
        assert not oom


if __name__ == '__main__':
    assert os.getenv('GITHUB_ACTIONS') == 'true' and RUST.exists()
    with futures.ThreadPoolExecutor(4) as pool:
        list(pool.map(soak,['node','hybrid','rust','reads']))
