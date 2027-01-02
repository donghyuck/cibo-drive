import assert from 'node:assert/strict';
// Inventory of declared API paths. A matching path says nothing about semantics.
import express from 'express';
import { reviewer } from '../dist/reviewer.js';
import { driveRouter } from '../dist/drive.js';
import { readFileSync } from 'node:fs';

const normalize = path => path.replace(/\/$/, '').replace(/:\w+|\{\w+\}/g, '{}');
const node = new Set();
const methods = new Set();
const mounts = new WeakMap();
function scan(router, parent) {
  for (const layer of router.stack) {
    if (layer.handle?.stack) scan(layer.handle, parent + mounts.get(layer));
    if (layer.route) {
      for (const path of [layer.route.path].flat()) {
        const pattern = normalize(parent + path);
        node.add(pattern);
        for (const [method, enabled] of Object.entries(layer.route.methods)) {
          if (!enabled) continue;
          if (method === '_all') {
            // aiFolderRoutes dispatches inside router.all. Other all() handlers
            // are middleware or fallbacks for already declared operations.
            if (pattern === '/api/ai-folders/{}') {
              methods.add('GET ' + pattern);
              methods.add('POST ' + pattern);
            }
          } else {
            methods.add(method.toUpperCase() + ' ' + pattern);
          }
        }
      }
    }
  }
}

// Express stores the compiled matcher, so record the original mount during setup.
const use = express.Router.prototype.use;
try {
  express.Router.prototype.use = function (...args) {
    const index = this.stack.length;
    const result = use.apply(this, args);
    for (const layer of this.stack.slice(index)) {
      mounts.set(layer, typeof args[0] === 'string' ? args[0] : '');
    }
    return result;
  };
  scan(driveRouter({
    db: {}, clientId: 'test', masterSubject: 'sample', origin: 'http://127.0.0.1:3000',
    bucket: 'local', s3: {}, serverEnv: {},
  }), '/api');
  if (process.argv.includes('--application')) {
    scan(reviewer('https://drive.example.invalid', async () => { throw Error('No outbound mail'); }), '/api');
  }
} finally {
  express.Router.prototype.use = use;
}

const contract = JSON.parse(readFileSync(new URL('../../../scripts/contracts/http.json', import.meta.url)));
const expected = process.argv.includes('--application') ? [...contract.drive, ...contract.reviewer] : contract.drive;
assert.deepEqual([...methods].sort(), expected.sort());
console.log('Node reference HTTP contract verified', methods.size);
