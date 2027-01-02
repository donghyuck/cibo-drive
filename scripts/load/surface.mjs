// Inventory of declared API paths. A matching path says nothing about semantics.
import { readFileSync, readdirSync } from 'node:fs';

const base = new URL('../../apps/rust-api/src/', import.meta.url);
const normalize = path => path.replace(/\/$/, '').replace(/:\w+|\{\w+\}/g, '{}');
const contract = JSON.parse(readFileSync(new URL('../contracts/http.json', import.meta.url)));
const methods = new Set(contract.drive);
if (process.argv.includes('--application')) {
  for (const method of contract.reviewer) methods.add(method);
}
const expected = new Set([...methods].map(method => method.split(' ')[1]));
const rust = new Set();
const rustMethods = new Set();

// Only inspect the method chain for this route. Do not count calls such as
// headers.get() or client.post() in a nested handler or middleware body.
function scanRustMethods(code, start, path) {
  let depth = 1;
  const tokens = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|[()]|\b(get|post|put|patch|delete|head|options)\s*(?=\()/g;
  tokens.lastIndex = start;
  for (let token; (token = tokens.exec(code));) {
    if (token[0] === '(') depth++;
    if (token[0] === ')' && --depth === 0) return;
    if (depth === 1 && token[1]) rustMethods.add(token[1].toUpperCase() + ' ' + path);
  }
  throw new Error('Unclosed route: ' + path);
}
for (const file of readdirSync(base, {recursive: true}).filter(f => f.endsWith('.rs'))) {
  const code = readFileSync(new URL(file, base), 'utf8');
  for (const match of code.matchAll(/\.route\(\s*"(\/api\/[^"]+)"\s*,/g)) {
    const path = normalize(match[1]);
    rust.add(path);
    scanRustMethods(code, match.index + match[0].length, path);
  }
  if (file.split('/').pop() === 'mailbox.rs' && /format!\("\/api\/personal-mail\/\{path\}"\),\s*post\(/.test(code)) {
    for (const [, op] of code.matchAll(/\("(\w+)",\s*"(?:list_mail_folders|search_mail|read_mail)"\)/g)) {
      rust.add('/api/personal-mail/' + op);
      rustMethods.add('POST /api/personal-mail/' + op);
    }
  }
}
const missing = [...expected].filter(path => !rust.has(path)).sort();
const extra = [...rust].filter(path => !expected.has(path)).sort();
const shared = expected.size - missing.length;
if (process.argv.includes('--probe')) {
  console.log(JSON.stringify({methods: [...methods].sort(), paths: [...rust].sort()}));
} else {
  console.log('API PATHS', JSON.stringify({node: expected.size, rust: rust.size, shared, missing: missing.length, extra}));
  if (missing.length) console.log('Missing Rust paths:\n' + missing.join('\n'));
  const missingMethods = [...methods].filter(m => !rustMethods.has(m)).sort();
  // Express handles this GET via middleware. Axum registers an explicit
  // authentication check followed by 405, not a read operation.
  const additional = [...rustMethods].filter(m => !methods.has(m)).sort();
  const unexpected = additional.filter(m => m !== 'GET /api/knowledge-mcp');
  console.log('HTTP declarations', JSON.stringify({
    reference: methods.size, matched: methods.size - missingMethods.length,
    missingMethods, additional,
  }));
  if (extra.length || missing.length || missingMethods.length || unexpected.length) process.exitCode = 1;
}
