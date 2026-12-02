import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('pdfjs-dist/package.json'));
const { version } = JSON.parse(
  await readFile(join(root, 'package.json'), 'utf8'),
);
const target = new URL('../public/pdfjs/' + version + '/', import.meta.url);
await mkdir(target, { recursive: true });
for (const name of ['pdf.worker.min.mjs', 'pdf.renderer.min.mjs']) {
  await cp(join(root, 'build', name), new URL(name, target));
}
for (const name of ['LICENSE', 'cmaps', 'iccs', 'standard_fonts', 'wasm']) {
  await cp(join(root, name), new URL(name, target), { recursive: true });
}
