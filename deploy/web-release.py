"""Switch trusted static exports without restarting the TLS or API containers."""
import argparse
import hashlib
from html.parser import HTMLParser
from pathlib import Path
import re
import signal
import subprocess
import tempfile
from urllib.parse import urlsplit
from uuid import uuid4

ROOT = '/config/cibo'
CONF = '/etc/caddy/Caddyfile'


def run(*args):
    return subprocess.check_output(args, text=True, timeout=120).strip()


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in ('src', 'href') and value and value.startswith('/_next/static/'):
                self.paths.add(urlsplit(value).path)


def validate(site):
    for entry in site.rglob('*'):
        if entry.name.startswith('.') or '\n' in entry.name or '\r' in entry.name:
            raise ValueError('Unexpected hidden file or control character in export')
        if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
            raise ValueError(f'Unexpected entry: {entry.name}')
    for page in ('index', 'about', 'guide', 'support', 'privacy', 'terms', 'notes'):
        parser = Assets()
        parser.feed((site / (page + '.html')).read_text())
        if not any(p.endswith('.js') for p in parser.paths):
            raise ValueError(f'No application scripts in {page}')
        for path in parser.paths:
            if '..' in path.split('/') or not (site / path[1:]).stat().st_size:
                raise ValueError(f'Invalid asset: {path}')


class Release:
    def __init__(self, options):
        self.args = options
        self.web = options.container

    def execute(self, *args):
        return run('docker', 'exec', self.web, *args)

    def shell(self, script, *args):
        return self.execute('sh', '-ec', 'cd /config/cibo; ' + script, 'web-release', *args)

    def install(self):
        # Upgrade the existing listener in place. New web images already include this file.
        config = Path(__file__).with_name('Caddyfile')
        if self.execute('cat', CONF) == config.read_text().strip():
            return
        if not self.args.bootstrap:
            raise RuntimeError('Review the installed Caddyfile and use --bootstrap once')
        run('docker', 'cp', str(config), self.web + ':' + CONF + '.next')
        # Caddy's local load endpoint validates and applies the configuration
        # transactionally. Avoid starting two extra Go processes in the 64 MiB cgroup.
        self.execute('wget', '-Y', 'off', '-qO-', '-T', '15', '--header',
                     'Content-Type: text/caddyfile', '--post-file', CONF + '.next',
                     'http://127.0.0.1:2019/load')
        self.execute('mv', CONF + '.next', CONF)

    def stage(self, site):
        name = 'site-' + uuid4().hex
        self.shell('mkdir "$1"', name)
        run('docker', 'cp', str(site) + '/.', self.web + ':' + ROOT + '/' + name)
        # Verify the copied export in the container before making it reachable.
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / 'checksums'
            with manifest.open('w') as output:
                for file in site.rglob('*'):
                    if file.is_file():
                        digest = hashlib.sha256()
                        with file.open('rb') as src:
                            for chunk in iter(lambda: src.read(65536), b''):
                                digest.update(chunk)
                        print(digest.hexdigest(), ' ', file.relative_to(site), sep='', file=output)
            run('docker', 'cp', str(manifest), self.web + ':' + ROOT + '/checksums')
            self.shell('cd "$1"; sha256sum -cs ../checksums', name)
        return name

    def check(self, name):
        expected = self.shell('sha256sum "$1/index.html"', name).split()[0]
        with tempfile.TemporaryDirectory() as tmp:
            body = Path(tmp) / 'response'
            checks = [('/', '200'), ('/api/me', '401')]
            for path, status in checks:
                result = run('curl', '-sS', '--max-time', '8', '-o', str(body),
                             '-w', '%{http_code}', self.args.origin + path)
                if result != status:
                    raise RuntimeError(f'{path} returned {result}')
                if path == '/':
                    if hashlib.sha256(body.read_bytes()).hexdigest() != expected:
                        raise RuntimeError('Incorrect live HTML')
                    assets = Assets()
                    assets.feed(body.read_text())
                    for ext in ('.js', '.css'):
                        paths = sorted(p for p in assets.paths if p.endswith(ext))
                        if paths:
                            checks.append((paths[0], '200'))
                elif path.startswith('/_next/'):
                    digest = self.shell('sha256sum "$1$2"', name, path).split()[0]
                    if hashlib.sha256(body.read_bytes()).hexdigest() != digest:
                        raise RuntimeError(f'Incorrect asset: {path}')

    def switch(self, active, previous):
        # Both links move in one rename. Only hashed assets may fall back.
        self.shell('''
          dir=$(mktemp -d pair-XXXXXXXX)
          ln -s "../$1" "$dir/site"
          ln -s "../$2" "$dir/previous"
          ln -s "$dir" "$dir.next"
          mv -Tf "$dir.next" live
        ''', active, previous)

    def deploy(self):
        self.execute('mkdir', '-p', ROOT)
        self.shell('mkdir lock')
        try:
            if self.args.site:
                validate(self.args.site.resolve())
            self.install()
            old = self.shell('if test -L live; then basename "$(readlink live/site)"; fi')
            if not old:
                if self.args.rollback:
                    raise RuntimeError('No previous release')
                # Docker copies the bootstrap snapshot outside the serving process's
                # cgroup. Keep it on disk, never buffer the export in Python.
                with tempfile.TemporaryDirectory() as tmp:
                    snapshot = Path(tmp) / 'snapshot'
                    run('docker', 'cp', self.web + ':/srv', str(snapshot))
                    old = self.stage(snapshot)
            if self.args.rollback:
                new = self.shell('basename "$(readlink live/previous)"')
            else:
                self.check(old)
                new = self.stage(self.args.site.resolve())
            if not all(re.fullmatch('site-[0-9a-f]{32}', n) for n in (new, old)):
                raise RuntimeError('Invalid release state')
            # A rejected candidate must never become the manual rollback target.
            prior = self.shell('if test -L live; then readlink live; fi')
            try:
                self.switch(new, old)
                self.check(new)
                if self.args.check:
                    run(str(self.args.check.resolve()), self.args.origin)
            except BaseException:
                if prior:
                    self.shell('ln -s "$1" restore.next; mv -Tf restore.next live', prior)
                else:
                    self.shell('rm -f live')
                self.check(old)
                print('Restored', old)
                raise
            print('Serving', new, 'previous', old)
        finally:
            self.shell('''
              # Do not reclaim any tree still referenced by the live pair.
              if [ -L live ]; then
                a=$(basename "$(readlink live/site)")
                b=$(basename "$(readlink live/previous)")
              else
                a=; b=
              fi
              for d in pair-*; do
                if [ "$d" != "$(readlink live || true)" ]; then rm -rf "$d"; fi
              done
              for d in site-*; do
                if [ "$d" != "$a" ] && [ "$d" != "$b" ]; then rm -rf "$d"; fi
              done
              rmdir lock
            ''')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--container', default='cibo-drive-prod-web-1')
    cli.add_argument('--origin', required=True)
    cli.add_argument('--bootstrap', action='store_true')
    cli.add_argument('--check', type=Path, help='Post-switch smoke test executable')
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument('--site', type=Path)
    action.add_argument('--rollback', action='store_true')
    options = cli.parse_args()
    options.origin = options.origin.rstrip('/')
    if not re.fullmatch(r'https://[a-zA-Z0-9.-]+(:[0-9]+)?', options.origin):
        cli.error('Expected HTTPS origin')
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    Release(options).deploy()
