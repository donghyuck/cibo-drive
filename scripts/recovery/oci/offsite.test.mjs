import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mkdir,
  mkdtemp,
  writeFile,
  truncate,
  rm,
  rmdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { publish, replayExisting } from './offsite.mjs';
import { digestFile } from '../state.mjs';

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

test('an interrupted streaming upload closes its body and preserves existing backups', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-offsite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cibo-20261205T005511Z.tar.gz.age');
  await writeFile(path, 'fixture');
  let body;
  const client = {
    listObjects: async () => ({ listObjects: { objects: [] } }),
    async putObject(request) {
      body = request.putObjectBody;
      assert.equal(request.retryConfiguration.backupBinaryBody, false);
      throw new Error('Connection interrupted');
    },
    getObject: async () => assert.fail('A failed upload cannot be verified'),
    deleteObject: async () => assert.fail('A failed upload cannot expire backups'),
  };
  await assert.rejects(publish(client, {}, path, 14, 1000), /Connection interrupted/);
  assert.equal(body.destroyed, true);
});

test('only multipart creation permission errors fall back to a conditional single PUT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-multipart-denied-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cibo-20261205T005511Z.tar.gz.age');
  const size = 64 * 1024 ** 2 + 1;
  await writeFile(path, 'fixture');
  await truncate(path, size);
  const expected = await digestFile(path);
  let writes = 0;
  let reads = 0;
  let error;
  const client = {
    listObjects: async () => ({ listObjects: { objects: [] } }),
    createMultipartUpload: async () => { throw error; },
    abortMultipartUpload: async () => assert.fail('No multipart upload was created'),
    async putObject(request) {
      writes++;
      assert.equal(request.ifNoneMatch, '*');
      assert.equal(request.contentLength, size);
      assert.equal(request.opcMeta.sha256, expected.sha256);
      assert.equal(request.retryConfiguration.backupBinaryBody, false);
      let bytes = 0;
      for await (const chunk of request.putObjectBody) bytes += chunk.length;
      assert.equal(bytes, size);
    },
    async getObject() {
      reads++;
      return { value: createReadStream(path) };
    },
  };
  for (const statusCode of [403, 404]) {
    error = Object.assign(Error('Multipart permission denied'), {
      statusCode, serviceCode: 'NotAuthorizedOrNotFound',
    });
    assert.deepEqual(await publish(client, {}, path, 14, size), expected);
  }
  for (const statusCode of [404, 412, 503]) {
    error = Object.assign(Error('Multipart creation failed'), { statusCode });
    await assert.rejects(publish(client, {}, path, 14, size), error);
  }
  assert.equal(writes, 2);
  assert.equal(reads, 2);
});

test('large archive uploads bounded parts and aborts an incomplete multipart upload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-multipart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cibo-20261204T120840Z.tar.gz.age');
  const partSize = 16 * 1024 ** 2;
  const size = partSize * 4 + 5;
  await writeFile(path, 'fixture');
  await truncate(path, size);
  let aborts = 0,
    calls = 0,
    fail = true,
    retryOnce = false,
    collision = false;
  const bodies = new Set();
  const client = {
    listObjects: async () => ({ listObjects: { objects: [] } }),
    createMultipartUpload: async (r) => {
      assert.equal(r.ifNoneMatch, '*');
      assert.deepEqual(r.createMultipartUploadDetails, {
        object: 'server/cibo-20261204T120840Z.tar.gz.age',
        metadata: { 'opc-meta-sha256': (await digestFile(path)).sha256 },
      });
      return { multipartUpload: { uploadId: 'fixture' } };
    },
    uploadPart: async (r) => {
      calls++;
      assert.equal(bodies.has(r.uploadPartBody), false);
      bodies.add(r.uploadPartBody);
      let bytes = 0;
      for await (const chunk of r.uploadPartBody) bytes += chunk.length;
      assert.equal(bytes, r.contentLength);
      assert.ok(bytes <= partSize);
      if (fail) throw Error('mock upload failure');
      if (retryOnce) {
        retryOnce = false;
        throw Object.assign(Error('mock transient failure'), {
          statusCode: 503,
        });
      }
      return { eTag: String(r.uploadPartNum) };
    },
    abortMultipartUpload: async (r) => {
      assert.equal(r.uploadId, 'fixture');
      aborts++;
    },
    commitMultipartUpload: async (r) => {
      assert.equal(r.ifNoneMatch, '*');
      assert.deepEqual(
        r.commitMultipartUploadDetails.partsToCommit,
        [1, 2, 3, 4, 5].map((partNum) => ({ partNum, etag: String(partNum) })),
      );
      if (collision)
        throw Object.assign(Error('remote object appeared before commit'), {
          statusCode: 412,
        });
    },
    getObject: async () => ({ value: createReadStream(path) }),
    deleteObject: async () =>
      assert.fail('A collision must preserve the completed object'),
  };
  await assert.rejects(
    publish(client, {}, path, 14, size * 2),
    /mock upload failure/,
  );
  assert.equal(aborts, 1);
  fail = false;
  retryOnce = true;
  assert.equal((await publish(client, {}, path, 14, size * 2)).size, size);
  assert.equal(calls, 7);
  assert.equal(aborts, 1);
  collision = true;
  await assert.rejects(
    replayExisting(client, {}, path, size * 2, await digestFile(path)),
    { statusCode: 412 },
  );
  assert.equal(aborts, 2);
});

test('replay verifies a pinned archive without deleting or overwriting completed backups', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cibo-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'cibo-20261204T120840Z.tar.gz.age';
  const path = join(dir, name);
  const data = Buffer.from('verified source');
  const source = {
    size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
  await writeFile(path, data);
  const lock = join(dir, '.backup-lock');
  const target = 'server/' + name;
  const objects = [
    {
      name: 'server/cibo-20261130T124711Z.tar.gz.age',
      size: 7,
      timeCreated: new Date(0),
      etag: 'retained',
    },
  ];
  let written = 0;
  let remote = data;
  const client = {
    listObjects: async () => ({ listObjects: { objects } }),
    putObject: async (r) => {
      assert.equal(r.objectName, target);
      assert.equal(r.ifNoneMatch, '*');
      assert.equal(r.opcMeta.sha256, source.sha256);
      const chunks = [];
      for await (const chunk of r.putObjectBody) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), data);
      written++;
    },
    getObject: async (r) => {
      assert.equal(r.objectName, target);
      return { value: Readable.from([remote]) };
    },
    deleteObject: async () =>
      assert.fail('Replay must preserve completed archives'),
  };
  await mkdir(lock);
  await assert.rejects(replayExisting(client, {}, path, 1000, source), {
    code: 'EEXIST',
  });
  await rmdir(lock);
  await assert.rejects(
    replayExisting(client, {}, path, 1000, {
      ...source,
      sha256: '0'.repeat(64),
    }),
    /preflight fingerprint/,
  );
  assert.equal(written, 0);
  assert.deepEqual(
    await replayExisting(client, {}, path, 1000, source),
    source,
  );
  objects.push({ name: target, size: data.length });
  assert.deepEqual(
    await replayExisting(client, {}, path, 1000, source),
    source,
  );
  remote = Buffer.alloc(data.length);
  await assert.rejects(
    replayExisting(client, {}, path, 1000, source),
    /checksum mismatch/,
  );
  assert.equal(written, 1);
});
