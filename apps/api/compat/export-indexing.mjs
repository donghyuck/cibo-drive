// Materialize the parameterized indexing query from the built reference API.
import { indexOperations } from '../dist/index-operations.js';
import { referenceQuery } from '../../../scripts/load/reference-query.mjs';
import assert from 'node:assert/strict';
const db = {async query(sql, params) {
  assert.equal(params.length, 7);
  const query = sql.split('\n').map(line => line.trimEnd()).join('\n').trim();
  assert(query.startsWith('WITH RECURSIVE tree'));
  referenceQuery('features/mcp/sql/index-list.sql',
    'SELECT to_jsonb(snapshot) FROM (\n' + query + '\n) snapshot\n');
  return {rows: [{allowed:true,root_exists:true,entries:[]}]};
}};
const route = indexOperations({db}).stack.find(layer => layer.route?.path==='/');
await route.route.stack[0].handle({query:{view:'index'}},{locals:{user:{space_id:1}},set(){return this},json(){}});
