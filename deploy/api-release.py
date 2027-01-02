"""Switch between two Compose API slots. Run beside production compose.yml."""
import argparse
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import select
import signal
import subprocess
import tarfile
import time
import tempfile
import urllib.request

ROOT = '/config/cibo'
HOLD = '/app/.cibo-background-hold'
CONF = '/etc/caddy/Caddyfile'
SLOTS = ('api', 'api-green')
MIB = 1024**2
RESERVE = 96
# Retain the original safety floor before spawning Docker to read Compose.
ADMISSION = 328


def run(*args, env=None, timeout=180):
    return subprocess.check_output(args, env=env, text=True, timeout=timeout).strip()


def compose(*args, **kw):
    return run('docker', 'compose', '--profile', 'rollout', *args, **kw)


def container(service):
    return compose('ps', '-aq', service)


def inspect(cid, key):
    return run('docker', 'inspect', '--format', '{{.' + key + '}}', cid)


def memory_pressure():
    # A high MemAvailable estimate can coexist with heavy page reclaim.
    pressure = Path('/proc/pressure/memory')
    if pressure.exists():
        for line in pressure.read_text().splitlines():
            if line.startswith('full ') and float(line.split()[1].split('=')[1]) >= 5:
                return True
    return False


def available():
    return 0 if memory_pressure() else free_memory()


def free_memory():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            free = int(line.split()[1]) // 1024
            limit = Path('/sys/fs/cgroup/memory.max')
            if limit.exists() and (value := limit.read_text().strip()) != 'max':
                current = int(limit.with_name('memory.current').read_text())
                free = min(free, (int(value) - current) // 1024**2)
            return free
    raise RuntimeError('Missing Linux MemAvailable')


def verify_candidate(active, candidate):
    # Compare actual stopped container settings without logging credentials.
    def settings(container):
        config = container['Config']
        env = dict(item.split('=', 1) for item in config['Env'] if '=' in item)
        prefixes = ('CIBO_', 'DATABASE_', 'GOOGLE_', 'MICROSOFT_', 'S3_', 'OAUTH_',
                    'ATLAS_', 'SMTP_', 'SESSION_', 'JWT_', 'AWS_')
        limits = ('Memory', 'MemorySwap', 'MemoryReservation', 'NanoCpus', 'CpuQuota',
                  'CpuPeriod', 'CpuShares', 'CpusetCpus', 'PidsLimit')
        return {
            'resources': [container['HostConfig'].get(key) for key in limits],
            'environment': {k: v for k, v in env.items() if k.startswith(prefixes)},
            'mounts': sorted((m['Source'], m['Destination'], m['RW']) for m in container['Mounts']),
            'user': config.get('User'),
            'compose files': config['Labels'].get('com.docker.compose.project.config_files'),
        }

    before, after = settings(active), settings(candidate)
    for key in before:
        if before[key] != after[key]:
            raise RuntimeError('Candidate differs in ' + key)


def guard(required):
    # Never wait on an actual shortage. A transient PSI spike can outlast
    # Docker startup, so wait for it to clear before advancing the release.
    for attempt in range(16):
        free = free_memory()
        print(f'Available {free} MiB, required {required} MiB', flush=True)
        if free < required:
            raise RuntimeError('Insufficient memory; defer release')
        if not memory_pressure():
            return
        if attempt == 15:
            raise RuntimeError('Sustained memory pressure; defer release')
        print('Memory pressure high; rechecking in 2s', flush=True)
        time.sleep(2)


def check_slots():
    # Compare the effective configuration including private host overrides.
    # Do not print the rendered environment or write it to disk.
    services = json.loads(compose('config', '--format', 'json'))['services']
    blue, green = (services[name] for name in SLOTS)
    green.pop('profiles', None)
    if blue != green:
        raise RuntimeError('API slot settings or memory limits differ')
    limit = int(blue.get('mem_limit') or 0)
    if limit <= 0 or limit % MIB:
        raise RuntimeError('Expected a positive whole-MiB API memory limit')
    return limit // MIB


def check_capacity():
    limit = check_slots()
    required = max(ADMISSION, limit + RESERVE)
    guard(required)
    return limit, required


def archive_ids(archive):
    manifest = json.load(archive.extractfile('manifest.json'))
    if len(manifest) != 1 or manifest[0].get('RepoTags'):
        raise ValueError('Expected a single untagged Docker image')
    config = archive.extractfile(manifest[0]['Config']).read()
    ids = ['sha256:' + hashlib.sha256(config).hexdigest()]
    # The classic Docker store uses the config digest. The containerd store
    # uses the OCI descriptor. Accept only a manifest bound to that config.
    if 'index.json' in archive.getnames():
        entries = json.load(archive.extractfile('index.json'))['manifests']
        if len(entries) != 1:
            raise ValueError('Expected a single platform')
        digest = entries[0]['digest']
        if not re.fullmatch('sha256:[0-9a-f]{64}', digest):
            raise ValueError('Invalid OCI digest')
        blob = archive.extractfile('blobs/sha256/' + digest[7:]).read()
        if ('sha256:' + hashlib.sha256(blob).hexdigest() != digest or
                json.loads(blob).get('config', {}).get('digest') != ids[0]):
            raise ValueError('OCI manifest does not match image config')
        ids.append(digest)
    return ids


def chunks(source, paced):
    # Keep only a small window of this archive in the page cache on small VMs.
    while data := source.read(MIB):
        yield data
        if paced:
            if hasattr(os, 'posix_fadvise'):
                os.posix_fadvise(source.fileno(), source.tell() - len(data),
                                 len(data), os.POSIX_FADV_DONTNEED)
            if available() < RESERVE:
                guard(RESERVE)


def feed_image(source, pipe, deadline):
    fd = pipe.fileno()
    os.set_blocking(fd, False)
    for data in chunks(source, True):
        start = time.monotonic()
        remaining = memoryview(data)
        while remaining:
            if time.monotonic() >= deadline:
                raise RuntimeError('Image feed timed out')
            if not select.select([], [fd], [], .25)[1]:
                if available() < RESERVE:
                    guard(RESERVE)
                continue
            remaining = remaining[os.write(fd, remaining):]
        # Limit the stream to 5 MiB/s, including time waiting on the daemon.
        time.sleep(max(0, .2 - (time.monotonic() - start)))
    pipe.close()


def import_image(args, required):
    """Consume only a trusted, externally built archive with out-of-band IDs."""
    if not re.fullmatch('sha256:[0-9a-f]{64}', args.image_id or ''):
        raise ValueError('Expected immutable image ID')
    if not re.fullmatch('[0-9a-f]{64}', args.sha256 or ''):
        raise ValueError('Expected archive SHA-256')
    guard(required)
    paced = getattr(args, 'low_memory', False)
    with open(args.archive, 'rb') as source:
        digest = hashlib.sha256()
        for chunk in chunks(source, paced):
            digest.update(chunk)
        if digest.hexdigest() != args.sha256:
            raise ValueError('Archive checksum mismatch')
        source.seek(0)
        with tarfile.open(fileobj=source, mode='r:') as archive:
            ids = archive_ids(archive)
            if args.image_id not in ids:
                raise ValueError('Archive image ID mismatch')
        source.seek(0)
        guard(required)
        # Avoid buffering the archive in RAM. Cancel the CLI on pressure and
        # never start a candidate until the daemon has finished loading.
        with subprocess.Popen(['docker', 'image', 'load', '--quiet'], stdin=subprocess.PIPE if paced else source,
                              stdout=subprocess.DEVNULL) as loader:
            try:
                deadline = time.monotonic() + 600
                if paced:
                    feed_image(source, loader.stdin, deadline)
                while loader.poll() is None:
                    if paced and available() < RESERVE:
                        guard(RESERVE)
                    if available() < RESERVE or time.monotonic() >= deadline:
                        raise RuntimeError('Image load aborted: memory pressure or timeout')
                    time.sleep(.25)
                if loader.returncode:
                    raise RuntimeError('Image load failed')
            finally:
                if loader.poll() is None:
                    loader.kill()
    guard(required)
    for digest in ids:
        result = subprocess.run(['docker','image','inspect','--format','{{.Id}}',digest],
                                capture_output=True, text=True, timeout=30)
        if result.returncode == 0 and result.stdout.strip() in ids:
            return result.stdout.strip()
    raise RuntimeError('Loaded image not found by verified digest')


def deploy(args):
    # No Docker CLI or Compose processes before this check. Serialize imports
    # even before entering the lock shared with web releases.
    guard(ADMISSION)
    with open('.api-release.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deploy_locked(args)


def deploy_locked(args):
    limit, required = check_capacity()
    web = container('web')

    def execute(*cmd):
        return run('docker', 'exec', web, *cmd)

    def shell(script, *params):
        return execute('sh', '-ec', 'cd /config/cibo; ' + script, 'api-release', *params)

    def load(path):
        execute('wget', '-Y', 'off', '-qO-', '-T', '15', '--header',
                'Content-Type: text/caddyfile', '--post-file', path,
                'http://127.0.0.1:2019/load')

    def switch(slot, rollback):
        shell('printf "# %s\\nreverse_proxy %s:4000\\n" "$2" "$1" >next && mv next upstream/live.caddy', slot, rollback)
        load(CONF)

    def ready(slot, cid):
        deadline = time.monotonic() + args.wait
        while time.monotonic() < deadline:
            guard(RESERVE)
            if inspect(cid, 'State.Running') != 'true' or inspect(cid, 'State.OOMKilled') == 'true':
                raise RuntimeError('API stopped during startup')
            try:
                for path in ('healthz', 'api/config'):
                    execute('wget', '-Y', 'off', '-T', '3', '-qO-', f'http://{slot}:4000/{path}')
                return
            except subprocess.CalledProcessError:
                time.sleep(1)
        raise RuntimeError('API did not become ready')

    def probe():
        with urllib.request.urlopen(args.origin.rstrip('/') + '/api/config', timeout=10) as response:
            if response.status != 200 or 'clientId' not in json.load(response):
                raise RuntimeError('Public API verification failed')

    def retire(cid):
        # Keep the stopped container including its exact image for rollback.
        run('docker', 'stop', '-t', '90', cid)

    execute('mkdir', '-p', ROOT + '/upstream')
    shell('mkdir lock')
    try:
        config = Path(__file__).with_name('Caddyfile')
        if execute('cat', CONF) != config.read_text().strip():
            if not args.bootstrap:
                raise RuntimeError('Install reviewed Caddyfile with --bootstrap')
            run('docker', 'cp', str(config), web + ':' + CONF + '.next')
            load(CONF + '.next')
            execute('mv', CONF + '.next', CONF)
        active = shell('if test -f upstream/live.caddy; then cat upstream/live.caddy; else echo reverse_proxy api:4000; fi')
        lines = active.splitlines()
        old = {f'reverse_proxy {s}:4000': s for s in SLOTS}[lines[-1]]
        saved = lines[0].removeprefix('# ') if len(lines) == 2 else '-'
        new = next(s for s in SLOTS if s != old)
        current, previous = container(old), container(new)
        ready(old, current)
        probe()
        if previous and inspect(previous, 'State.Running') == 'true':
            raise RuntimeError('Both slots running; inspect before proceeding')
        guard(required)
        old_image = inspect(current, 'Image')
        if args.rollback and not saved.startswith('sha256:'):
            raise RuntimeError('No verified previous API')
        image = saved if args.rollback else import_image(args, required)
        target = run('docker', 'image', 'inspect', '--format', '{{.Id}}', image)
        if target == old_image:
            raise RuntimeError('Image already active')
        # Keep a reference even if a later failed release recreates the idle slot.
        project = run('docker', 'inspect', '--format',
                      '{{index .Config.Labels "com.docker.compose.project"}}', web)
        run('docker', 'tag', old_image, project + '-release:' + old)
        if saved.startswith('sha256:'):
            run('docker', 'tag', saved, project + '-release:' + new)
        guard(required)
        candidate = None
        switched = False
        try:
            if (args.rollback and previous and inspect(previous, 'Image') == target
                    and int(inspect(previous, 'HostConfig.Memory')) == limit * MIB):
                candidate = previous
            else:
                compose('up', '--no-start', '--force-recreate', '--no-deps',
                        '--pull', 'never', '--no-build', new,
                        env=dict(os.environ, API_IMAGE=target))
                candidate = container(new)
            if inspect(candidate, 'Image') != target:
                raise RuntimeError('Candidate image mismatch')
            if int(inspect(candidate, 'HostConfig.Memory')) != limit * MIB:
                raise RuntimeError('Unexpected candidate memory limit')
            # Also gate a stopped rollback slot. Never set a marker on a live API.
            if inspect(candidate, 'State.Running') != 'false':
                raise RuntimeError('Expected a stopped API candidate')
            if not args.rollback:
                verify_candidate(*json.loads(run('docker', 'inspect', current, candidate)))
            with tempfile.NamedTemporaryFile() as marker:
                run('docker', 'cp', marker.name, candidate + ':' + HOLD)
            guard(required)
            run('docker', 'start', candidate)
            ready(new, candidate)
            guard(RESERVE)
            switched = True
            switch(new, old_image)
            guard(RESERVE)
            probe()
            if args.check:
                run(args.check, args.origin, timeout=30)
            for _ in range(args.drain):
                guard(RESERVE)
                time.sleep(1)
            guard(RESERVE)
            ready(new, candidate)
            probe()
            guard(RESERVE)
        except BaseException:
            if switched:
                switch(old, saved)
            failed = candidate or container(new)
            if failed:
                retire(failed)
            probe()
            raise
        retire(current)
        # The previous worker is now stopped. Do not reverse the proxy to a
        # stopped API if activation itself fails. The marker removal is idempotent.
        run('docker', 'exec', '-u', '0', candidate, 'rm', '-f', HOLD)
        print(f'Serving {new}, rollback {old}')
    finally:
        shell('rmdir lock')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument('--archive', type=Path)
    cli.add_argument('--low-memory', action='store_true', help='Pace verified Docker image import on small hosts')
    cli.add_argument('--sha256')
    cli.add_argument('--image-id')
    action.add_argument('--rollback', action='store_true')
    action.add_argument('--preflight', action='store_true')
    cli.add_argument('--origin', required=True)
    cli.add_argument('--bootstrap', action='store_true')
    cli.add_argument('--check')
    cli.add_argument('--wait', type=int, default=120)
    cli.add_argument('--drain', type=int, default=15)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    args = cli.parse_args()
    if args.rollback and (args.sha256 or args.image_id):
        cli.error('Rollback uses the previous local image only')
    if args.preflight:
        guard(ADMISSION)
        limit, required = check_capacity()
        print(f'API slot settings match: {limit} MiB per slot, {required} MiB required')
    else:
        deploy(args)
