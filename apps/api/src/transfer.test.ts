import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import type { Request } from 'express';
import { withUpload } from './transfer.js';
import { MiB } from './upload-policy.js';

function request(chunks: Buffer[], headers = {}) {
  return Object.assign(Readable.from(chunks), {
    is: () => true, headers, complete: true, aborted: false,
  }) as unknown as Request;
}

test('exact limit, replay and digest agree across chunk boundaries', async () => {
  const data = Buffer.alloc(MiB, 99);
  await withUpload(request([data.subarray(0, 3), data.subarray(3)]), 1, async file => {
    assert.equal(file.length, MiB);
    assert.equal(file.checksum, createHash('sha256').update(data).digest('hex'));
    assert.deepEqual(await buffer(file.stream()), data);
    assert.deepEqual(await buffer(file.stream()), data);
  });
});

test('reject oversized declared and chunked bodies, and interrupted uploads', async () => {
  const never = async () => assert.fail('unexpected save');
  await assert.rejects(withUpload(request([], {'content-length': MiB+1}), 1, never), {status:413});
  await assert.rejects(withUpload(request([Buffer.alloc(MiB), Buffer.alloc(1)]), 1, never), {status:413});
  await assert.rejects(withUpload(Object.assign(request([]), {complete:false}), 1, never), {status:400});
});

test('FIFO releases after storage failure, rejects overflow and skips cancellations', async () => {
  const order: number[] = [];
  const requests = Array.from({length:10}, () => request([Buffer.from('a')]));
  const results = Promise.allSettled(requests.map((req, i) =>
    withUpload(req, 1, async () => {
      order.push(i);
      if (!i) throw Error('storage failed');
    })));
  requests[2].destroy();
  const errors = (await results).filter(r => r.status === 'rejected');
  assert.deepEqual(errors.map(r => r.reason.status ?? r.reason.message), ['storage failed',400,503]);
  assert.deepEqual(order,[0,1,3,4,5,6,7,8]);
});
