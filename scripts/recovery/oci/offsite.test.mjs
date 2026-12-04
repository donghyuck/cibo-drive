import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, truncate, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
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

test('large archive uploads bounded parts and aborts an incomplete multipart upload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-multipart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cibo-20261204T120840Z.tar.gz.age');
  const partSize = 16 * 1024 ** 2;
  const size = partSize * 4 + 5;
  await writeFile(path, 'fixture');
  await truncate(path, size);
  let aborts = 0, calls = 0, fail = true;
  const client = {
    listObjects: async () => ({ listObjects: { objects: [] } }),
    createMultipartUpload: async (r) => {
      assert.equal(r.ifNoneMatch, '*');
      assert.equal(r.createMultipartUploadDetails.object, 'server/cibo-20261204T120840Z.tar.gz.age');
      return { multipartUpload: { uploadId: 'fixture' } };
    },
    uploadPart: async (r) => {
      calls++;
      let bytes = 0;
      for await (const chunk of r.uploadPartBody) bytes += chunk.length;
      assert.equal(bytes, r.contentLength);
      assert.ok(bytes <= partSize);
      if (fail) throw Error('mock upload failure');
      return { eTag: String(r.uploadPartNum) };
    },
    abortMultipartUpload: async (r) => { assert.equal(r.uploadId, 'fixture'); aborts++; },
    commitMultipartUpload: async (r) => {
      assert.equal(r.ifNoneMatch, '*');
      assert.deepEqual(r.commitMultipartUploadDetails.partsToCommit,
        [1, 2, 3, 4, 5].map(partNum => ({ partNum, etag: String(partNum) })));
    },
    getObject: async () => ({ value: createReadStream(path) }),
  };
  await assert.rejects(publish(client, {}, path, 14, size * 2), /mock upload failure/);
  assert.equal(aborts, 1);
  fail = false;
  assert.equal((await publish(client, {}, path, 14, size * 2)).size, size);
  assert.equal(calls, 6);
  assert.equal(aborts, 1);
});
