// Inspect source dependencies separately from static runtime imports.
import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

const roots = ['apps/web/app', 'apps/web/src', 'apps/api/src'];
const files = roots.flatMap(root => globSync(root + '/**/*.{ts,tsx}'))
  .filter(path => !path.endsWith('.d.ts')).sort();
const names = new Set(files);
const graph = new Map();
const config = JSON.parse(readFileSync('apps/web/tsconfig.json', 'utf8'));
const aliases = config.compilerOptions.paths;
for (const [fileAlias, [path]] of Object.entries(aliases)) {
  assert(path.startsWith('./src/'), fileAlias + ' must use a production implementation');
}

function target(file, specifier) {
  const path = aliases[specifier]?.[0];
  if (!path && !specifier.startsWith('.')) return;
  const base = path ? join('apps/web', path) : join(dirname(file), specifier.replace(/\.js$/, ''));
  assert(!base.startsWith('apps/web/design-preview/'), file + ' imports ' + base);
  if (file.startsWith('apps/web/src/')) {
    assert(!base.startsWith('apps/web/app/'), file + ' imports route asset ' + base);
  }
  return ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map(ext => base + ext).find(x => names.has(x));
}

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  for (const {fileName} of ts.preProcessFile(source, true, true).importedFiles) {
    const dep = target(file, fileName);
    if (!dep || !file.startsWith('apps/web/src/')) continue;

    if (!file.startsWith('apps/web/src/features/')) {
      assert(!dep.startsWith('apps/web/src/features/'), file + ' imports feature ' + dep);
    }
  }
  const js = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
  }).outputText;
  const statements = ts.createSourceFile(file, js, ts.ScriptTarget.Latest).statements;
  graph.set(file, statements.filter(s => ts.isImportDeclaration(s) || ts.isExportDeclaration(s))
    .map(s => s.moduleSpecifier && target(file, s.moduleSpecifier.text)).filter(Boolean));
}

// The frozen Node reference still has one mutual dependency.
const legacy = ['apps/api/src/drive-db.ts', 'apps/api/src/root-access.ts'];
const visited = new Set();
const stack = [];
function walk(file) {
  const start = stack.indexOf(file);
  if (start !== -1) {
    const cycle = stack.slice(start);
    assert.deepEqual([...cycle].sort(), legacy, 'Runtime cycle ' + cycle.join(' -> '));
    return;
  }
  if (visited.has(file)) return;
  visited.add(file);
  stack.push(file);
  for (const dep of graph.get(file)) walk(dep);
  stack.pop();
}
files.forEach(walk);
console.log('Checked module boundaries and static import cycles in', files.length, 'files');

// Keep SQL definitions in the feature that owns them. Nested modules such as
// SVN pull and push implementations must respect the same boundary as routes.
const featureRoot = 'apps/rust-api/src/features';
const rustFiles = globSync(featureRoot + '/**/*.rs');
// Existing handler dependencies only. Lower each ceiling as policies move.
const repoLimits = new Map(Object.entries({
  'accounts/routes.rs': 7, 'ai/routes.rs': 21, 'ai/management.rs': 22,
  'backup/routes.rs': 3, 'catalog/routes.rs': 7, 'oauth/routes.rs': 8,
  'mcp/operations.rs': 14, 'mcp/discovery.rs': 4,
}));
const features = new Set();
for (const file of rustFiles) {
  const [feature, module] = file.slice(featureRoot.length + 1).split('/');
  if (feature === 'mod.rs') continue;
  features.add(feature);
  if (module === 'repo.rs' || module === 'repo') continue;
  const code = readFileSync(file, 'utf8');
  const relative = file.slice(featureRoot.length + 1);
  if (repoLimits.has(relative) || /\/(routes|mcp)(\.rs|\/)/.test(relative)) {
    const count = code.match(/\brepo\s*::/g)?.length ?? 0;
    assert(count <= (repoLimits.get(relative) ?? 0), relative + ' must call services for new repository work');
  }
  assert(!/\bsqlx::query\w*\b|\.(?:execute|fetch_one|fetch_optional|fetch_all)\s*\(/.test(code), file + ' should define SQL in its repository');
}
for (const feature of features) {
  for (const layer of ['repo', 'service']) {
    const base = join(featureRoot, feature, layer);
    assert(rustFiles.includes(base + '.rs') || rustFiles.includes(join(base, 'mod.rs')),
      feature + ' is missing its ' + layer + ' module');
  }
}
console.log('Checked Rust service and repository boundaries in', features.size, 'features');
