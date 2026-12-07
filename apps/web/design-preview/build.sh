#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
CIBO_STATIC_EXPORT=true NEXT_PUBLIC_CIBO_DESIGN_PREVIEW=true npm run build -w @cibo/web
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const documents = JSON.parse(readFileSync('apps/web/design-preview/documents.json', 'utf8'));
for (const doc of documents) {
  const directory = 'apps/web/out/api/files/' + doc.id;
  mkdirSync(directory, { recursive: true });
  writeFileSync(directory + '/preview.md', '# ' + doc.title + '\n\n' + doc.text + '\n');
}
JS
