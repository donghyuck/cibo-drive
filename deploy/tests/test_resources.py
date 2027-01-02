"""Render deployment settings without a Docker daemon or operator credentials."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
MIB = 1024**2
RELEASE = runpy.run_path(str(ROOT / 'api-release.py'))


def render(*files, settings='', example=False):
    # Use an isolated .env so this also checks settings read from a file.
    with tempfile.TemporaryDirectory() as tmp:
        envfile = Path(tmp) / '.env'
        template = (ROOT / files[0]).with_name('.env.example')
        envfile.write_text((template.read_text() if example else '') + settings)
        env = dict(PATH=os.environ['PATH'], HOME=str(Path.home()), API_IMAGE='api:test',
                   WEB_IMAGE='web:test', BACKUP_IMAGE='backup:test',
                   SITE_DOMAIN='drive.example.org', DATABASE_URL='postgres://db/cibo',
                   S3_ENDPOINT='https://s3.example.org', S3_BUCKET='fixture',
                   S3_ACCESS_KEY_ID='fixture', S3_SECRET_ACCESS_KEY='fixture',
                   GOOGLE_CLIENT_ID='fixture', CIBO_MASTER_GOOGLE_SUB='fixture',
                   OBJECT_DATA_DIR=tmp)
        cmd = ['docker', 'compose', '--env-file', str(envfile), '--profile', 'rollout']
        for name in files:
            cmd.extend(['-f', str(ROOT / name)])
        output = subprocess.check_output(cmd + ['config', '--format', 'json'], env=env, cwd=tmp)
        return json.loads(output)['services']


class ResourceTest(unittest.TestCase):
    def check_limits(self, services, expected):
        for name, (memory, runtime, cpu) in expected.items():
            slot = services[name]
            self.assertEqual(int(slot['mem_limit']), memory * MIB, name)
            self.assertEqual(float(slot.get('cpus', 0)), cpu, name)
            if name in ('objects', 'web'):
                self.assertEqual(slot['environment']['GOMEMLIMIT'], f'{runtime}MiB')
            else:
                self.assertEqual(slot['environment']['NODE_OPTIONS'], f'--max-old-space-size={runtime}')

    def capacity(self, services, free):
        check = RELEASE['check_capacity']
        with patch.dict(check.__globals__, compose=Mock(return_value=json.dumps({'services': services})),
                        free_memory=lambda: free, memory_pressure=lambda: False):
            return check()

    def test_standalone_inherits_both_slots_and_worker_limits(self):
        for overrides in ('', 'CIBO_API_MEMORY_MIB=250\nCIBO_EXTRACTION_MEMORY_MIB=278\nCIBO_API_CPUS=0.75\nCIBO_EXTRACTION_CPU_SHARES=320\n'):
            base = render('compose.yml', settings=overrides)
            rust = render('compose.yml', 'compose.rust.yml', settings=overrides+'CIBO_EXTRACTION_IMAGE=worker:test\n')
            for name in ('api', 'api-green', 'extraction'):
                for key in ('mem_limit','memswap_limit','cpus','cpu_shares','pids_limit','read_only'):
                    self.assertEqual(base[name].get(key), rust[name].get(key), (name,key))
            for name in ('api','api-green'):
                self.assertIn('cibo-rust-api --healthcheck', rust[name]['healthcheck']['test'][-1])
                self.assertEqual(base[name]['image'],rust[name]['image'])
            self.assertEqual(rust['extraction']['command'],['--extract'])
            self.assertEqual(rust['extraction']['image'],'worker:test')

    def test_existing_installs_and_examples(self):
        defaults = dict(api=(232, 112, 0), web=(64, 42, 0), extraction=(256, 64, 0),
                        objects=(352, 240, 0), backup=(180, 72, .5))
        for example in (False, True):
            services = render('compose.yml', 'compose.backup.yml', example=example)
            self.check_limits(services, defaults)
            self.assertEqual(int(services['extraction']['cpu_shares']), 256)
            self.assertEqual(self.capacity(services, 328), (232, 328))
            self.check_limits(render('storage/compose.yml', example=example), {'objects': defaults['objects']})

    def test_overrides_and_release_threshold(self):
        settings = """CIBO_WEB_MEMORY_MIB=128
CIBO_WEB_GO_MIB=80
CIBO_WEB_CPUS=0.5
CIBO_API_MEMORY_MIB=512
CIBO_API_HEAP_MIB=256
CIBO_API_CPUS=1.5
CIBO_EXTRACTION_MEMORY_MIB=384
CIBO_EXTRACTION_HEAP_MIB=96
CIBO_EXTRACTION_CPU_SHARES=512
CIBO_EXTRACTION_CPUS=0.75
CIBO_OBJECTS_MEMORY_MIB=640
CIBO_OBJECTS_GO_MIB=400
CIBO_OBJECTS_CPUS=1
CIBO_BACKUP_MEMORY_MIB=300
CIBO_BACKUP_HEAP_MIB=128
CIBO_BACKUP_CPUS=0.25
"""
        services = render('compose.yml', 'compose.backup.yml', settings=settings)
        self.check_limits(services, dict(api=(512, 256, 1.5), web=(128, 80, .5),
                                        extraction=(384, 96, .75), objects=(640, 400, 1),
                                        backup=(300, 128, .25)))
        self.assertEqual(int(services['extraction']['cpu_shares']), 512)
        self.check_limits(render('storage/compose.yml', settings=settings), {'objects': (640, 400, 1)})
        self.assertEqual(self.capacity(services, 608), (512, 608))
        with self.assertRaisesRegex(RuntimeError, 'Insufficient memory'):
            self.capacity(services, 607)

    def test_unsafe_or_mismatched_slots(self):
        services = render('compose.yml')
        services['api-green']['mem_limit'] = str(512 * MIB)
        with self.assertRaisesRegex(RuntimeError, 'slot settings'):
            self.capacity(services, 1024)
        for limit in (None, '0', '-1', str(MIB + 1)):
            for slot in RELEASE['SLOTS']:
                services[slot]['mem_limit'] = limit
            with self.assertRaisesRegex(RuntimeError, 'whole-MiB'):
                self.capacity(services, 1024)


if __name__ == '__main__':
    unittest.main()
