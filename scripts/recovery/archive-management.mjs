// Only the backup worker has access to the archive directory.
import {
  lstat,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

const archiveName = /^cibo-\d{8}T\d{6}Z\.tar\.gz\.age$/;

export async function refreshArchives(settings, archives) {
  const inventory = join(settings, 'status', 'archives.json');
  let previous;
  try {
    previous = await readFile(inventory, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let lastDeletion = previous ? JSON.parse(previous).lastDeletion : null;
  const processed = [];
  for (const request of await readdir(settings)) {
    if (!request.startsWith('delete-')) continue;
    const name = request.slice('delete-'.length);
    if (!archiveName.test(name)) continue;
    let outcome = 'deleted';
    try {
      const path = join(archives, name);
      if (!(await lstat(path)).isFile())
        throw new Error('Not a regular archive');
      await unlink(path);
    } catch (error) {
      outcome = error.code === 'ENOENT' ? 'absent' : 'failed';
    }
    lastDeletion = { name, outcome, at: new Date().toISOString() };
    console.info('Backup archive deletion', name, outcome);
    processed.push(request);
  }
  const files = [];
  for (const name of (await readdir(archives)).sort().reverse()) {
    if (!archiveName.test(name)) continue;
    const info = await lstat(join(archives, name));
    if (info.isFile())
      files.push({ name, size: info.size, at: info.mtime.toISOString() });
  }
  const json = JSON.stringify({ files, lastDeletion });
  if (json !== previous) {
    await writeFile(inventory + '.new', json, { mode: 0o644 });
    await rename(inventory + '.new', inventory);
  }
  const coverageDir = join(settings, 'status', 'coverage');
  const retained = new Set(files.map(f => f.name + '.json'));
  for (const name of await readdir(coverageDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    if (name.endsWith('.json') && archiveName.test(name.slice(0,-5)) && !retained.has(name))
      await unlink(join(coverageDir,name));
  }
  for (const request of processed) await unlink(join(settings, request));
}
