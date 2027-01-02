import { globSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const preview = process.argv.includes('--preview');
const samples = JSON.parse(readFileSync('apps/web/design-preview/documents.json', 'utf8'));
const chunks = globSync('apps/web/out/_next/static/chunks/**/*.js');
assert(chunks.length && samples.length, 'Expected static chunks and sample fixtures');
const ids = new Set(samples.map(d => d.id));
const found = new Set();
for (const chunk of chunks) {
  const source = readFileSync(chunk, 'utf8');
  for (const id of ids) if (source.includes(id)) found.add(id);
}
assert.equal(found.size, preview ? ids.size : 0, 'Unexpected preview fixtures in static export');
console.log('Sample documents in static build', found.size);
