import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Use local fixtures only, even if the operator has real mail settings.
const env = {
  ...process.env, NEXT_TELEMETRY_DISABLED: '1', CIBO_STATIC_EXPORT: 'true',
  CIBO_SELF_CHECK: 'no',
  CIBO_EXTRACT_PYTHON: process.env.CIBO_EXTRACT_PYTHON || resolve('apps/api/extraction/.venv/bin/python'),
};
const run = (command, ...args) => execFileSync(command, args, { env, stdio: 'inherit' });
const npm = (...args) => run(process.execPath, process.env.npm_execpath, ...args);
const node = (...args) => run(process.execPath, ...args);

node('scripts/check-structure.mjs');
npm('run', 'typecheck');
npm('test');
run(env.CIBO_EXTRACT_PYTHON, '-m', 'unittest', 'discover', '-s', 'apps/api/extraction');
run('python3', 'deploy/tests/test_release_pressure.py');
run('python3', 'deploy/tests/test_resources.py');
run('python3', 'scripts/test-public-plugin.py');
node('--test', 'scripts/recovery/*.test.mjs', 'scripts/recovery/oci/*.test.mjs');
npm('run', 'build');
node('scripts/check-web-preview.mjs');
const { packageVersion } = JSON.parse(readFileSync('apps/web/src/shared/config/chatgpt-plugin.json', 'utf8'));
const zip = 'apps/web/out/downloads/cibo-drive-' + packageVersion + '.zip';
run('unzip', '-tq', zip);
node('--import', 'tsx', 'apps/api/compat/check-oauth-local.mjs', zip);
node('apps/api/compat/check-reviewer.mjs');
npm('run', 'test:ui');
