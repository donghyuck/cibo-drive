import { Readable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { HttpError, lockSpace, transaction } from './drive-db.js';
import {
  discardUncommittedObject,
  registerNewEntry,
  rejectDuplicate,
} from './drive-create.js';
import { requireStorageWrite, storageFor } from './object-storage.js';
import { folder } from './drive-reads.js';
import type { Settings } from './drive.js';

type Source = { response: Response; recheck: () => Promise<void> };
type Expected = { size: number } | { blob: string };
const changed = () =>
  new HttpError(
    409,
    '원본이 변경되었거나 전송이 중단되었습니다. 다시 선택하세요.',
  );
const partSize = 8 * 1024 * 1024;

// Some NAVER UploadPart responses report the Unix epoch. The SDK samples
// successful Date headers for future signatures, including the abort request.
export function repositoryPart(input: ConstructorParameters<typeof UploadPartCommand>[0]) {
  const command = new UploadPartCommand(input);
  command.middlewareStack.add(next => async args => {
    const result = await next(args);
    const response = result.response as {headers?: Record<string,string>};
    const headers = response.headers;
    if (headers?.date && Date.parse(headers.date) === 0) delete headers.date;
    return result;
  }, { name: 'ignoreInvalidPartDate', step: 'deserialize', priority: 'low' });
  return command;
}

// Repository copies never traverse the browser upload endpoint. Stage a private
// object first, then revalidate access and publish its metadata in one transaction.
export async function importOriginal(
  settings: Settings,
  user: { id: string; space_id: number },
  parent: string,
  name: string,
  expected: Expected,
  open: () => Promise<Source>,
  signal: AbortSignal,
) {
  const { db } = settings;
  const storageId = (await folder(db, parent, user.space_id, true)).storage_id;
  const generation = await transaction(db, (c) =>
    requireStorageWrite(c, storageId, user.space_id),
  );
  if ((await db.query('SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL',[parent,name])).rowCount)
    throw new HttpError(409, '같은 이름의 항목이 있습니다.');
  const { s3, bucket } = await storageFor(settings, storageId);
  const key = randomUUID(),
    target = { Bucket: bucket, Key: key };
  const { response, recheck } = await open();
  if (!response.body) throw changed();
  const reader = response.body.getReader();
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  const length = response.headers.get('content-length');
  const declared =
    'size' in expected
      ? expected.size
      : length === null
        ? null
        : Number(length);
  const gitHash = (n: number) =>
    createHash(
      'blob' in expected && expected.blob.length === 40 ? 'sha1' : 'sha256',
    ).update('blob ' + n + '\0');
  const blob =
    'blob' in expected && declared !== null ? gitHash(declared) : undefined;
  const sha = createHash('sha256');
  const parts: { PartNumber: number; ETag: string }[] = [];
  const buffer = Buffer.allocUnsafe(partSize);
  let used = 0,
    size = 0,
    uploadId: string | undefined,
    staged = false;
  const sendPart = async () => {
    if (!uploadId) {
      uploadId = (
        await s3.send(new CreateMultipartUploadCommand(target), {
          abortSignal: signal,
        })
      ).UploadId;
      if (!uploadId)
        throw new HttpError(502, '저장소 분할 업로드를 시작하지 못했습니다.');
    }
    const PartNumber = parts.length + 1;
    const { ETag } = await s3.send(
      repositoryPart({
        ...target,
        UploadId: uploadId,
        PartNumber,
        Body: buffer.subarray(0, used),
      }),
      { abortSignal: signal },
    );
    if (!ETag) throw changed();
    parts.push({ PartNumber, ETag });
    used = 0;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      size += value.length;
      if (declared !== null && size > declared) throw changed();
      sha.update(value);
      blob?.update(value);
      for (let offset = 0; offset < value.length; ) {
        const count = Math.min(value.length - offset, partSize - used);
        buffer.set(value.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used === partSize) await sendPart();
      }
    }
    signal.throwIfAborted();
    if (declared !== null && declared !== size) throw changed();
    if ('blob' in expected) {
      if (blob && blob.digest('hex') !== expected.blob) throw changed();
      if (
        !uploadId &&
        buffer
          .subarray(0, Math.min(64, used))
          .toString()
          .startsWith('version https://git-lfs.github.com/spec/v1')
      )
        throw new HttpError(
          415,
          'Git LFS 원본을 확인할 수 없어 가져오지 않았습니다.',
        );
    }
    staged = true;
    if (uploadId) {
      if (used) await sendPart();
      await s3.send(
        new CompleteMultipartUploadCommand({
          ...target,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        }),
        { abortSignal: signal },
      );
      uploadId = undefined;
    } else {
      await s3.send(
        new PutObjectCommand({ ...target, Body: buffer.subarray(0, used) }),
        { abortSignal: signal },
      );
    }
    // Git blob IDs include length. Chunked responses need a second, streamed pass.
    if ('blob' in expected && !blob) {
      const hash = gitHash(size);
      if (parts.length) {
        const { Body } = await s3.send(new GetObjectCommand(target), {
          abortSignal: signal,
        });
        if (!(Body instanceof Readable)) throw changed();
        for await (const chunk of Body) hash.update(chunk);
      } else hash.update(buffer.subarray(0, used));
      if (hash.digest('hex') !== expected.blob) throw changed();
    }
    const checksum = sha.digest('hex');
    await recheck();
    return await transaction(db, async (client) => {
      await lockSpace(client, user.space_id);
      const live = await folder(client, parent, user.space_id, true);
      if (live.storage_id !== storageId) throw changed();
      await requireStorageWrite(client, storageId, user.space_id, {
        storageId,
        generation,
      });
      const member = await client.query(
        `SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
        WHERE m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2 AND m.team_role_cd IN ('editor','admin') AND a.acnt_stts_cd='active' FOR SHARE`,
        [user.space_id, user.id],
      );
      if (!member.rowCount)
        throw new HttpError(403, '팀 폴더 편집 권한이 필요합니다.');
      if (
        (
          await client.query(
            'SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL',
            [parent, name],
          )
        ).rowCount
      )
        throw new HttpError(409, '같은 이름의 항목이 있습니다.');
      await rejectDuplicate(client, settings, user.space_id, checksum, size);
      signal.throwIfAborted();
      return registerNewEntry(
        client,
        user,
        parent,
        name,
        storageId,
        key,
        size,
        checksum,
      );
    });
  } catch (e) {
    if (uploadId)
      await s3
        .send(
          new AbortMultipartUploadCommand({ ...target, UploadId: uploadId }),
        )
        .catch(() => console.warn('Repository multipart cleanup failed'));
    if (staged) await discardUncommittedObject(settings, { storageId, key });
    if (e instanceof Error && e.name === 'RequestTimeTooSkewed')
      throw new HttpError(502, '저장소 요청 시각이 일치하지 않아 파일을 저장하지 못했습니다.');
    if (!(e instanceof HttpError))
      console.warn('Repository import failed', {completedParts:parts.length, error:e instanceof Error ? e.name : 'unknown'});
    throw e;
  } finally {
    signal.removeEventListener('abort',cancel);
    await reader.cancel().catch(() => {});
  }
}
