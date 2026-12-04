// Store only immutable object keys from a successfully published backup.
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const [manifestPath, directory, archive] = process.argv.slice(2);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const keys = [...manifest.files, ...(manifest.versions ?? [])].map(
  (o) => ({ storageId: manifest.version >= 3 ? o.storageId : 1, key: o.key }),
);
await mkdir(directory, { recursive: true, mode: 0o700 });
const path = join(directory, archive + '.json');
await writeFile(path + '.tmp', JSON.stringify(keys), { mode: 0o600 });
await rename(path + '.tmp', path);
