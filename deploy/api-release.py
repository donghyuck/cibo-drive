"""Switch between two Compose API slots. Run beside production compose.yml."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import urllib.request

ROOT = '/config/cibo'
CONF = '/etc/caddy/Caddyfile'
SLOTS = ('api', 'api-green')
LIMIT = 232
RESERVE = 64


def run(*args, env=None, timeout=180):
    return subprocess.check_output(args, env=env, text=True, timeout=timeout).strip()


def compose(*args, **kw):
    return run('docker', 'compose', '--profile', 'rollout', *args, **kw)


def container(service):
    return compose('ps', '-aq', service)


def inspect(cid, key):
    return run('docker', 'inspect', '--format', '{{.' + key + '}}', cid)


def available():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
    raise RuntimeError('Missing Linux MemAvailable')


def guard(required):
    free = available()
    print(f'Available {free} MiB, required {required} MiB', flush=True)
    if free < required:
        raise RuntimeError('Insufficient memory; defer release')


def deploy(args):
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
        time.sleep(args.drain)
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
        guard(LIMIT + RESERVE)
        old_image = inspect(current, 'Image')
        if args.rollback and not saved.startswith('sha256:'):
            raise RuntimeError('No verified previous API')
        image = saved if args.rollback else args.image
        target = run('docker', 'image', 'inspect', '--format', '{{.Id}}', image)
        if target == old_image:
            raise RuntimeError('Image already active')
        # Keep a reference even if a later failed release recreates the idle slot.
        project = run('docker', 'inspect', '--format',
                      '{{index .Config.Labels "com.docker.compose.project"}}', web)
        run('docker', 'tag', old_image, project + '-release:' + old)
        if saved.startswith('sha256:'):
            run('docker', 'tag', saved, project + '-release:' + new)
        switched = False
        try:
            if args.rollback and previous and inspect(previous, 'Image') == target:
                run('docker', 'start', previous)
            else:
                compose('up', '-d', '--no-deps', '--pull', 'never', '--no-build', new,
                        env=dict(os.environ, API_IMAGE=image))
            candidate = container(new)
            if inspect(candidate, 'Image') != target:
                raise RuntimeError('Candidate image mismatch')
            if int(inspect(candidate, 'HostConfig.Memory')) != LIMIT * 1024**2:
                raise RuntimeError('Unexpected candidate memory limit')
            ready(new, candidate)
            switched = True
            switch(new, old_image)
            probe()
            if args.check:
                run(args.check, args.origin, timeout=30)
            guard(RESERVE)
            probe()
        except BaseException:
            if switched:
                switch(old, saved)
                probe()
            failed = container(new)
            if failed:
                retire(failed)
            raise
        retire(current)
        print(f'Serving {new}, rollback {old}')
    finally:
        shell('rmdir lock')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument('--image')
    action.add_argument('--rollback', action='store_true')
    cli.add_argument('--origin', required=True)
    cli.add_argument('--bootstrap', action='store_true')
    cli.add_argument('--check')
    cli.add_argument('--wait', type=int, default=120)
    cli.add_argument('--drain', type=int, default=15)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    deploy(cli.parse_args())
