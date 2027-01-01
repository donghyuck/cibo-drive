import { createHash, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Request } from 'express';
import { HttpError } from './drive-db.js';
import { checkUploadSize, MiB } from './upload-policy.js';
import { readSlice } from './preview-cache.js';

export type Spool = { length: number; checksum: string; stream(): Readable };

export async function measure<T>(operation: 'upload'|'download'|'copy', work: () => Promise<T>) {
  if (process.env.CIBO_TRANSFER_METRICS !== 'true') return work();
  const start = performance.now();
  const before = process.memoryUsage();
  let ok = false;
  try {
    const result = await work();
    ok = true;
    return result;
  } finally {
    console.info(JSON.stringify({event:'transfer',operation,ok,ms:Math.round(performance.now()-start),
      before,after:process.memoryUsage()}));
  }
}

// Bound both open descriptors and disk page cache on small hosts. Queue only headers.
let active = false;
const waiting = new Set<() => void>();
async function acquire(req: Request) {
  if (!active) { active = true; return; }
  if (waiting.size >= 8) throw new HttpError(503,'업로드가 많습니다. 잠시 후 다시 시도하세요.');
  await new Promise<void>((resolve,reject) => {
    const finish = (error?: Error) => {
      waiting.delete(wake);
      clearTimeout(timer);
      req.off('close', cancel);
      if (error) reject(error); else resolve();
    };
    const wake = () => finish();
    const cancel = () => finish(new HttpError(400,'업로드가 중단되었습니다.'));
    const timer = setTimeout(() => finish(new HttpError(503,'업로드 대기 시간이 초과됐습니다.')), 60000);
    waiting.add(wake);
    req.once('close', cancel);
    if (req.destroyed) cancel();
  });
}

export async function withUpload<T>(req: Request, limit: number, save: (file: Spool) => Promise<T>) {
  if (!req.is('application/octet-stream')) throw new HttpError(400,'원본 파일이 필요합니다.');
  if ((req.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity')
    throw new HttpError(415,'압축하지 않은 원본을 보내세요.');
  const declared = Number(req.headers['content-length']);
  if (declared > limit * MiB) {
    req.resume();
    checkUploadSize(declared,limit);
  }
  await acquire(req);
  try {
    const path = join(tmpdir(),'cibo-upload-'+randomUUID());
    const file = await open(path,'wx+',0o600);
    try {
      await unlink(path);
      const hash = createHash('sha256');
      let length = 0;
      // Preserve the socket so a chunked over-limit request receives its 413.
      for await (const chunk of req.iterator({destroyOnReturn:false})) {
        length += chunk.length;
        if (length > limit * MiB) { req.resume(); checkUploadSize(length,limit); }
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      if (!req.complete || req.aborted) throw new HttpError(400,'업로드가 중단되었습니다.');
      return await save({length,checksum:hash.digest('hex'),
        stream:()=>Readable.from(readSlice(file,0,length-1),{objectMode:false})});
    } finally { await file.close(); }
  } finally {
    const wake = waiting.values().next().value;
    if (wake) wake(); else active = false;
  }
}
