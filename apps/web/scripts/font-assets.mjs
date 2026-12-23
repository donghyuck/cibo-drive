import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { cp, mkdir } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('pretendard/package.json'));
const source = join(root, 'dist/web/variable');
const target = new URL('../public/fonts/pretendard/', import.meta.url);
await mkdir(target, { recursive: true });
for (const name of ['pretendardvariable-dynamic-subset.css', 'woff2-dynamic-subset']) {
  await cp(join(source, name), new URL(name, target), { recursive: true });
}
await cp(join(root, 'dist/LICENSE.txt'), new URL('LICENSE.txt', target));
