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
        old = package()
        public = package('--public-preview')
        app = json.loads(old['.app.json'])['apps']['cibo-drive']['id']
        self.assertNotIn(app.encode(), b''.join(public.values()))
        self.assertEqual(set(public) - set(old), {'plugin.json', 'mcp.json'})
        self.assertEqual(set(old) - set(public), {'.app.json', '.codex-plugin/plugin.json'})
        for path in set(public) & set(old):
            self.assertEqual(public[path], old[path], path)
        self.assertEqual(sum(path.endswith('/SKILL.md') for path in public), 11)
        manifest = json.loads(public['plugin.json'])
        self.assertEqual(manifest['version'], '2.0.0')
        ext = manifest['extensions']['com.openai']
        for key in ['apps', 'hooks']:
            self.assertNotIn(key, manifest)
            self.assertNotIn(key, ext)
        for key, count in [('positive', 5), ('negative', 3)]:
            self.assertEqual(len(ext['review']['test_cases'][key]), count)
        servers = json.loads(public['mcp.json'])['mcpServers']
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
