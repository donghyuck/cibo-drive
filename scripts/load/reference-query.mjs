// Committed Rust queries are the runtime source. Regeneration is opt-in.
import {readFileSync, writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

export function referenceQuery(name, text) {
  const url = new URL('../../apps/rust-api/src/' + name, import.meta.url);
  if (process.argv.includes('--write')) {
    writeFileSync(url, text);
    return;
  }
  assert.equal(readFileSync(url, 'utf8'), text, name + ' differs from the Node reference');
}
