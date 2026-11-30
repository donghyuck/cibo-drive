import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { publish } from './offsite.mjs';

test('verify remote bytes before expiring only owned archives', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-offsite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'cibo-20261130T030000Z.tar.gz.age',
    path = join(dir, name);
  await writeFile(path, 'fixture');
  const old = {
    name: 'server/cibo-20261001T030000Z.tar.gz.age',
    timeCreated: new Date(0),
    etag: 'first',
    size: 7,
  };
  const items = [
    old,
    { ...old, name: 'another/file' },
    { ...old, name: 'server/unrelated' },
  ];
  const deleted = [];
  let uploaded = 0,
    content = 'bad';
  const client = {
    listObjects: async () => ({ listObjects: { objects: items } }),
    putObject: async (r) => {
      for await (const _ of r.putObjectBody) {
      }
      assert.equal(r.ifNoneMatch, '*');
      uploaded++;
    },
    getObject: async () => ({ value: Readable.from([Buffer.from(content)]) }),
    deleteObject: async (r) => deleted.push([r.objectName, r.ifMatch]),
  };
  await assert.rejects(publish(client, {}, path, 14, 22), /capacity/);
  assert.equal(uploaded, 0);
  await assert.rejects(publish(client, {}, path, 14, 1000), /checksum/);
  assert.deepEqual(deleted, []);
  items.push({ ...old, name: 'server/' + name });
  content = 'fixture';
  assert.equal((await publish(client, {}, path, 14, 1000)).size, 7);
  assert.equal(uploaded, 1);
  assert.deepEqual(deleted, [[old.name, 'first']]);
});
