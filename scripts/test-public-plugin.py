"""Offline package contract tests for both distribution paths."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]


def package(*flags):
    with tempfile.TemporaryDirectory() as directory:
        base = Path(directory)
        script = root / 'scripts/package-chatgpt-plugin.py'
        if flags == ('--website',):
            # Exercise the actual website output path without touching live downloads.
            (base / 'scripts').mkdir()
            (base / 'apps/web').mkdir(parents=True)
            for source in ('plugin', 'apps/web/app', 'apps/web/src'):
                (base / source).symlink_to(root / source, target_is_directory=True)
            script = shutil.copy(script, base / 'scripts')
            subprocess.run([sys.executable, script, '--website'], check=True)
            path, = (base / 'apps/web/public/downloads').glob('*.zip')
            if path.name != 'cibo-drive-0.3.4.zip':
                raise ValueError(f'Unexpected download name {path.name}')
        else:
            path = base / 'plugin.zip'
            subprocess.run([sys.executable, script, *flags, '--output', path], check=True)
        with ZipFile(path) as z:
            if z.testzip() or len(set(z.namelist())) != len(z.namelist()):
                raise ValueError('Invalid ZIP or duplicate entry')
            return {key: z.read(key) for key in z.namelist()}


class PackageTest(unittest.TestCase):
    def test_website_matches_portal_and_desktop_uses_discovery(self):
        website = package('--website')
        portal = package('--public-preview')
        self.assertEqual(website, portal)
        desktop = package('--marketplace')
        for files in (portal, desktop):
            manifest = json.loads(files['plugin.json'])
            notes = manifest['extensions']['com.openai']['publication']['release_notes']
            self.assertTrue(notes.startswith(f"Version {manifest['version']}. "))
        self.assertEqual(set(desktop), set(portal))
        connection = json.loads(desktop['mcp.json'])
        server = connection['mcpServers']['cibo-drive']
        self.assertEqual(server, {'url':'https://cibo-drive.duckdns.org/api/mcp','type':'streamable-http'})
        expected = json.loads(portal['mcp.json'])
        del expected['mcpServers']['cibo-drive']['extensions']
        self.assertEqual(connection, expected)
        for name in set(portal) - {'mcp.json'}:
            with self.subTest(entry=name):
                self.assertEqual(desktop[name], portal[name])

    def test_private_search_scope(self):
        package_files = package('--website')
        interface = json.loads(package_files['plugin.json'])['extensions']['com.openai']['interface']
        self.assertEqual(len(interface['defaultPrompt']), 3)
        for prompt in interface['defaultPrompt']:
            self.assertIn('only Cibo Drive', prompt)
            self.assertIn('Do not search the web', prompt)
        for name, content in package_files.items():
            if name.endswith('/SKILL.md'):
                self.assertIn('웹 로그인을 요청하지 않는다', content.decode(), name)
                self.assertIn('공개 웹 검색이나 다른 서비스로 대체하지 않는다', content.decode(), name)

    def test_desktop_local_oauth(self):
        local = package('--desktop-local')
        public = package('--public-preview')
        meta = json.loads(local['.codex-plugin/plugin.json'])
        listing = json.loads(public['plugin.json'])
        for field in ['name', 'version']:
            self.assertEqual(meta[field], listing[field])
        self.assertEqual(meta['mcpServers'], './.mcp.json')
        self.assertEqual({k:v for k,v in local.items() if not k.endswith('.json')},
                         {k:v for k,v in public.items() if not k.endswith('.json')})
        server = json.loads(local['.mcp.json'])['mcpServers']['cibo-drive']
        self.assertEqual(server['oauth'], {'clientId': 'cibo-codex'})
        self.assertEqual(server['scopes'], ['documents:read'])
        self.assertEqual(server['url'], 'https://cibo-drive.duckdns.org/api/mcp')

    def test_public_preview(self):
        live = package()
        public = package('--public-preview')
        self.assertEqual(set(live), set(public))
        self.assertNotIn('.app.json',live)
        self.assertNotIn(b'asdk_app_', b''.join(live.values()))
        info = json.loads(live['plugin.json'])
        self.assertEqual(info['name'],'cibo-drive')
        self.assertEqual(info['version'],'0.3.4')
        self.assertEqual(info['extensions']['com.openai']['interface']['displayName'],'Cibo Drive')
        self.assertNotIn('review',info['extensions']['com.openai'])
        for path in set(live) - {'plugin.json'}:
            self.assertEqual(public[path],live[path],path)
        self.assertEqual(sum(path.endswith('/SKILL.md') for path in public), 11)
        manifest = json.loads(public['plugin.json'])
        self.assertEqual(manifest['version'], '0.3.4')
        ext = manifest['extensions']['com.openai']
        self.assertLessEqual(len(ext['interface']['shortDescription']),30)
        for key in ['apps', 'hooks']:
            self.assertNotIn(key, manifest)
            self.assertNotIn(key, ext)
        for key, count in [('positive', 5), ('negative', 3)]:
            self.assertEqual(len(ext['review']['test_cases'][key]), count)
        servers = json.loads(public['mcp.json'])['mcpServers']
        self.assertEqual(json.loads(live['mcp.json'])['mcpServers'], servers)
        self.assertEqual(manifest['name'], 'cibo-drive')
        self.assertEqual(list(servers), ['cibo-drive'])
        server = servers['cibo-drive']
        self.assertEqual(server['type'], 'streamable-http')
        self.assertEqual(server['url'], 'https://cibo-drive.duckdns.org/api/mcp')
        self.assertNotIn('headers', server)
        self.assertNotIn('.mcp.json', public)
        self.assertNotIn('.app.json', public)
        self.assertEqual(set(server), {'url', 'type', 'extensions'})
        origin = 'https://cibo-drive.duckdns.org'
        self.assertEqual(server['extensions'], {'com.openai': {'auth': {
            'type': 'oauth', 'authorizationServerBase': origin,
            'authorizationUrl': origin + '/api/oauth/authorize',
            'tokenUrl': origin + '/api/oauth/token', 'resource': server['url'],
            'client': {'mode': 'provided', 'clientId': 'cibo-chatgpt',
                       'tokenEndpointAuthMethod': 'none'},
            'baseScopes': ['documents:read'], 'defaultScopes': ['documents:read'],
        }}})
        for forbidden in [b'clientSecret', b'client_secret', b'asdk_app_', b'cibo-codex']:
            self.assertNotIn(forbidden, public['mcp.json'])


if __name__ == '__main__':
    unittest.main()
