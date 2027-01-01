// Inventory of declared API paths. A matching path says nothing about semantics.
import express from 'express';
import { driveRouter } from '../../apps/api/dist/drive.js';
import { readFileSync, readdirSync } from 'node:fs';

const base = new URL('../../apps/rust-api/src/', import.meta.url);
const normalize = path => path.replace(/\/$/, '').replace(/:\w+|\{\w+\}/g, '{}');
const node = new Set();
const rust = new Set();
const mounts = new WeakMap();
function scan(router, parent) {
  for (const layer of router.stack) {
    if (layer.handle?.stack) scan(layer.handle, parent + mounts.get(layer));
    if (layer.route) {
      for (const path of [layer.route.path].flat()) node.add(normalize(parent + path));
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
} finally {
  express.Router.prototype.use = use;
}

for (const file of readdirSync(base).filter(f => f.endsWith('.rs'))) {
  const code = readFileSync(new URL(file, base), 'utf8');
  for (const [, path] of code.matchAll(/\.route\(\s*"(\/api\/[^"]+)"/g)) {
    rust.add(normalize(path));
  }
  if (file === 'mailbox.rs' && code.includes('format!("/api/personal-mail/{path}"')) {
    for (const [, op] of code.matchAll(/\("(\w+)",\s*"(?:list_mail_folders|search_mail|read_mail)"\)/g)) {
      rust.add('/api/personal-mail/' + op);
    }
  }
}
const missing = [...node].filter(path => !rust.has(path)).sort();
const extra = [...rust].filter(path => !node.has(path)).sort();
const shared = node.size - missing.length;
console.log('API PATHS', JSON.stringify({node: node.size, rust: rust.size, shared, missing: missing.length, extra}));
console.log('Missing Rust paths (methods and behavior not evaluated):\n' + missing.join('\n'));
if (extra.length || shared < 107) process.exitCode = 1;
