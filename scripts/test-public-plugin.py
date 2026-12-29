"""Offline package contract tests for both distribution paths."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]


def package(*flags):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'plugin.zip'
        subprocess.run([sys.executable, root / 'scripts/package-chatgpt-plugin.py',
                        *flags, '--output', path], check=True)
        with ZipFile(path) as z:
            if z.testzip() or len(set(z.namelist())) != len(z.namelist()):
                raise ValueError('Invalid ZIP or duplicate entry')
            return {key: z.read(key) for key in z.namelist()}


class PackageTest(unittest.TestCase):
    def test_public_preview(self):
        live = package()
        public = package('--public-preview')
        self.assertEqual(set(live), set(public))
        self.assertNotIn('.app.json',live)
        self.assertNotIn(b'asdk_app_', b''.join(live.values()))
        info = json.loads(live['plugin.json'])
        self.assertEqual(info['name'],'cibo-drive')
        self.assertEqual(info['version'],'0.2.3')
        self.assertEqual(info['extensions']['com.openai']['interface']['displayName'],'Cibo Drive')
        self.assertNotIn('review',info['extensions']['com.openai'])
        for path in set(live) - {'plugin.json'}:
            self.assertEqual(public[path],live[path],path)
        self.assertEqual(sum(path.endswith('/SKILL.md') for path in public), 11)
        manifest = json.loads(public['plugin.json'])
        self.assertEqual(manifest['version'], '0.2.3')
        ext = manifest['extensions']['com.openai']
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
        auth = server['extensions']['com.openai']['auth']
        self.assertEqual(auth['client'], dict(mode='provided', clientId='cibo-chatgpt',
                                             tokenEndpointAuthMethod='none'))
        self.assertEqual(auth['baseScopes'], ['documents:read'])


if __name__ == '__main__':
    unittest.main()
