import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const release = process.argv[2] === '--web-release';
for (const key of ['DATABASE_URL', 'S3_ENDPOINT']) {
  if (!URL.canParse(process.env[key]) ||
      !['localhost', '127.0.0.1'].includes(new URL(process.env[key]).hostname))
    throw new Error(key + ' must point at the local test stack');
}
if (release && !process.env.CIBO_TEST_WEB_IMAGE)
  throw new Error('Set CIBO_TEST_WEB_IMAGE to a different, previously built web image');

const files = readdirSync('apps/api/src')
  .filter(file => /\.(integration|acceptance)\.test\.ts$/.test(file))
  .filter(file => (file === 'web-release.integration.test.ts') === release)
  .sort().map(file => 'apps/api/src/' + file);
if (!files.length) throw new Error('No integration tests found');
console.log('Running %d integration and acceptance suites', files.length);
const result = spawnSync(process.execPath, [
  '--import', 'tsx', '--test', '--test-concurrency=1', ...files,
], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
