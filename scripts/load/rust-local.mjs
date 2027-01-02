import assert from 'node:assert/strict';
import {withLocalRust} from '../native/local.mjs';

await withLocalRust(async ({base}) => {
  for (const [path, expected] of [['/healthz',200],['/api/config',200],['/api/me',401],['/api/search',401]]) {
    const response = await fetch(new URL(path, base), {redirect:'error', signal:AbortSignal.timeout(5000)});
    await response.text();
    assert.equal(response.status, expected, path);
  }
  console.log('Rust startup, repeat migration and unauthenticated session checks passed');
});
