// Materialize the parameterized indexing query from the built reference API.
import { indexOperations } from '../../apps/api/dist/index-operations.js';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = {async query(sql, params) {
  assert.equal(params.length, 7);
  const query = sql.split('\n').map(line => line.trimEnd()).join('\n').trim();
  assert(query.startsWith('WITH RECURSIVE tree'));
  writeFileSync(new URL('../../apps/rust-api/src/index-list.sql',import.meta.url),
    'SELECT to_jsonb(snapshot) FROM (\n' + query + '\n) snapshot\n');
  return {rows: [{allowed:true,root_exists:true,entries:[]}]};
}};
const route = indexOperations({db}).stack.find(layer => layer.route?.path==='/');
await route.route.stack[0].handle({query:{view:'index'}},{locals:{user:{space_id:1}},set(){return this},json(){}});
