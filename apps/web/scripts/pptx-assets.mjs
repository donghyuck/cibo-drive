import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const target = new URL('../public/pptx-reader/', import.meta.url);
const renderer = dirname(createRequire(import.meta.url).resolve('@aiden0z/pptx-renderer'));
const result = await build({
  entryPoints: [fileURLToPath(new URL('pptx-frame.js', import.meta.url))],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  minify: true,
  write: false,
});
const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const hash = createHash('sha256').update(script).digest('base64');
await mkdir(target, { recursive: true });
await writeFile(
  new URL('reader.html', target),
  `<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><title>PowerPoint 슬라이드</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; base-uri 'none'; form-action 'none'">
<style>body{margin:0;display:grid;place-items:center;min-height:100vh}main{position:relative;overflow:hidden}main>div{transform-origin:0 0}a{pointer-events:none}</style>
</head><body><main></main><script>${script}</script></body></html>`,
);
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses']) {
  await cp(join(renderer, '..', name), new URL(name, target), { recursive: true });
}
