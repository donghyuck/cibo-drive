import type { Spool } from './transfer.js';
import { requireRootPermission } from './root-access.js';
import { requireStorageWrite, storageOwnedBy, storageFor, type StorageSettings } from './object-storage.js';
import { archiveOriginal, measureOriginal } from './file-versions.js';
import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type pg from 'pg';
import {
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { HttpError, lockSpace, nameOf, transaction } from './drive-db.js';

import {
  checkUploadSize,
  uploadLimit,
  maxUploadMiB,
  MiB,
} from './upload-policy.js';
export const sha256 = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');
export const documentExtensions = ['.pdf','.docx','.pptx','.txt','.md','.epub','.xlsx','.xlsm','.csv','.hwpx'];
export function supportsDocumentText(name:string) {
  return documentExtensions.includes(extname(name).toLowerCase());
}
export function fileName(raw: unknown) {
  const name=nameOf(raw);
  if(!supportsDocumentText(name))throw new HttpError(400,'지원하지 않는 확장자입니다.');
  return name;
}

type FingerprintRow = {
  id: string;
  storage_id: number;
  s3_objt_key: string;
  file_sha256: string | null;
  file_sz: string | null;
};

async function fingerprint(
  client: pg.PoolClient,
  settings: StorageSettings,
  file: FingerprintRow,
) {
  if (file.file_sha256 !== null && file.file_sz !== null)
    return file.file_sha256;
  const { s3, bucket } = await storageFor(settings, file.storage_id, client);
  const original = await measureOriginal(s3, bucket, file.s3_objt_key);
  if (
    (file.file_sz !== null && Number(file.file_sz) !== original.size) ||
    (file.file_sha256 !== null && file.file_sha256 !== original.checksum)
  )
    throw new HttpError(409, '기존 원본의 무결성을 확인할 수 없습니다.');
  await client.query(
    'UPDATE doc_artcl SET file_sha256=$2,file_sz=$3 WHERE artcl_idntfr=$1',
    [file.id, original.checksum, original.size],
  );
  return original.checksum;
}

// The caller holds the space lock until the object and its row are committed.
export async function rejectDuplicate(
  client: pg.PoolClient,
  settings: StorageSettings,
  space: number,
  checksum: string,
  size: number,
  exclude?: string,
  ai = false,
) {
  const { rows } = await client.query<FingerprintRow & { name: string }>(
    `SELECT artcl_idntfr id,${ai?"CASE WHEN ai_allowed($1,artcl_idntfr,'read') THEN artcl_nm END":"artcl_nm"} AS name,storage_id,s3_objt_key,file_sha256,file_sz FROM doc_artcl
     WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL
       AND artcl_idntfr IS DISTINCT FROM $4::uuid
       AND (file_sha256=$2 OR (file_sha256 IS NULL AND (file_sz=$3 OR file_sz IS NULL)))
     ORDER BY file_sha256 NULLS LAST, artcl_idntfr`,
    [space, checksum, size, exclude ?? null],
  );
  for (const candidate of rows) {
    if ((await fingerprint(client, settings, candidate)) === checksum)
      throw new HttpError(
        409,
        candidate.name ? `같은 내용의 파일이 이미 있습니다: ${candidate.name}` : '파일을 저장할 수 없습니다.',
      );
  }
}

type EntryUser = { id: string; space_id: number };
type Replacement = { id: string; revision: number; sourceRevision?: number };
type Reservation = { storageId: number; generation: number };
export type StoredObject = { storageId: number; key: string };

export async function discardUncommittedObject(
  settings: StorageSettings & { db: pg.Pool },
  { storageId, key }: StoredObject,
) {
  const referenced = await settings.db.query(
    'SELECT 1 FROM doc_artcl WHERE storage_id=$2 AND s3_objt_key=$1 UNION ALL SELECT 1 FROM doc_artcl_ver WHERE storage_id=$2 AND s3_objt_key=$1',
    [key, storageId],
  );
  if (!referenced.rowCount) {
    const { s3, bucket } = await storageFor(settings, storageId);
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}

export async function createEntry(
  settings: StorageSettings & { db: pg.Pool },
  user: EntryUser,
  parent: string,
  name: string,
  bytes: Buffer | Spool | null,
  authorize?: (client: pg.PoolClient) => Promise<void>,
  replacement?: Replacement,
  reservation?: Reservation,
  explicitCopy=false,
) {
  let staged: StoredObject | undefined;
  try {
    return await transaction(settings.db, async (client) => {
      await lockSpace(client, user.space_id);
      await authorize?.(client);
      return writeEntry(client, settings, user, parent, name, bytes,
        (storageId, key) => { staged = { storageId, key }; }, replacement, reservation, !!authorize&&!explicitCopy, explicitCopy);
    });
  } catch (error) {
    if (staged) await discardUncommittedObject(settings, staged);
    throw error;
  }
}

// The caller owns the space lock, transaction and cleanup of every staged object.
export async function writeEntry(
  client: pg.PoolClient,
  settings: StorageSettings,
  user: EntryUser,
  parent: string,
  name: string,
  bytes: Buffer | Spool | null,
  trackObject: (storageId: number, key: string) => void,
  replacement?: Replacement,
  reservation?: Reservation,
  allowExistingContent = false,
  preserveRepositoryPaths = false,
) {
  let checksum = bytes === null ? null : Buffer.isBuffer(bytes) ? sha256(bytes) : bytes.checksum;
  let size = bytes?.length ?? null;
  let storedKey: string | null = null;
  if (bytes)
    checkUploadSize(bytes.length, await uploadLimit(client, user.space_id));
  const live = await client.query(
    `SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
      AND s3_objt_key IS NULL AND del_grp_idntfr IS NULL AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}`,
    [parent, user.space_id],
  );
  if (!live.rowCount)
    throw new HttpError(404, '대상 폴더를 찾을 수 없습니다.');
  const existing = (
    await client.query(
      `SELECT artcl_idntfr AS id,doc_space_idntfr,s3_objt_key IS NULL AS folder,file_sz,
        file_sha256,cn_ver_no,rstr_src_ver_no,storage_id,s3_objt_key,
        ${storageOwnedBy('doc_artcl.storage_id', '$3')} AS owned
       FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL`,
      [parent, name, user.space_id],
    )
  ).rows[0];
  if (existing && (existing.doc_space_idntfr !== user.space_id || !existing.owned))
    throw new HttpError(404, '대상 파일을 찾을 수 없습니다.');
  const storageId = existing?.storage_id ?? live.rows[0].storage_id;
  await requireRootPermission(client,user,storageId,replacement ? 'update' : 'create');
  if (bytes !== null || replacement)
    await requireStorageWrite(client, storageId, user.space_id, reservation);
  if (replacement) {
    if (
      !existing ||
      existing.folder ||
      existing.id !== replacement.id ||
      (!bytes && replacement.sourceRevision === undefined)
    )
      throw new HttpError(409, '교체 대상의 이름이나 위치가 바뀌었습니다.');
    if (replacement.sourceRevision !== undefined) {
      if (
        existing.cn_ver_no === replacement.revision + 1 &&
        existing.rstr_src_ver_no === replacement.sourceRevision
      )
        return {
          id: existing.id,
          revision: existing.cn_ver_no,
          size: Number(existing.file_sz),
          sha256: existing.file_sha256,
        };
      if (existing.cn_ver_no !== replacement.revision)
        throw new HttpError(
          409,
          '현재 버전이 변경됐습니다. 목록을 다시 확인하세요.',
        );
      // Serialize with history eviction across spaces until the source has been copied.
      await client.query(
        'LOCK TABLE doc_artcl_ver IN SHARE ROW EXCLUSIVE MODE',
      );
      const {
        rows: [source],
      } = await client.query(
        `SELECT storage_id,s3_objt_key,file_sz,file_sha256 FROM doc_artcl_ver
         WHERE artcl_idntfr=$1 AND cn_ver_no=$2 AND ${storageOwnedBy('doc_artcl_ver.storage_id', '$3')}`,
        [existing.id, replacement.sourceRevision, user.space_id],
      );
      if (!source)
        throw new HttpError(404, '보관 중인 버전을 찾을 수 없습니다.');
      const { s3, bucket } = await storageFor(settings, source.storage_id, client);
      const obj = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: source.s3_objt_key }),
        { abortSignal: AbortSignal.timeout(60000) },
      );
      if (
        !obj.Body ||
        obj.ContentLength !== Number(source.file_sz) ||
        obj.ContentLength > maxUploadMiB * MiB
      )
        throw new HttpError(502, '보관 원본의 크기가 일치하지 않습니다.');
      bytes = Buffer.from(await obj.Body.transformToByteArray());
      size = bytes.length;
      checksum = sha256(bytes);
      if (
        size !== Number(source.file_sz) ||
        checksum !== source.file_sha256
      )
        throw new HttpError(502, '보관 원본의 체크섬이 일치하지 않습니다.');
    }
    existing.file_sha256 = await fingerprint(client, settings, existing);
    if (
      replacement.sourceRevision === undefined &&
      existing.file_sha256 === checksum &&
      (existing.cn_ver_no === replacement.revision ||
        existing.cn_ver_no === replacement.revision + 1)
    )
      return {
        id: existing.id,
        size,
        sha256: checksum,
        revision: existing.cn_ver_no,
      };
    if (existing.cn_ver_no !== replacement.revision)
      throw new HttpError(
        409,
        '원본이 이미 변경되었습니다. 최신 파일을 확인하세요.',
      );
  } else if (existing) {
    if (existing.folder === (bytes === null)) {
      const sameContent =
        existing.folder ||
        (await fingerprint(client, settings, existing)) === checksum;
      if (sameContent && allowExistingContent)
        return { id: existing.id, size, sha256: checksum };
      if (sameContent && bytes !== null)
        throw new HttpError(
          409,
          `같은 내용의 파일이 이미 있습니다: ${name}`,
        );
    }
    throw new HttpError(409, '같은 이름의 항목이 있습니다.');
  }
  if (bytes !== null) {
    if (replacement?.sourceRevision === undefined)
      if(!preserveRepositoryPaths)await rejectDuplicate(
        client,
        settings,
        user.space_id,
        checksum!,
        bytes.length,
        replacement?.id,
        !!reservation,
      );
    const { s3, bucket } = await storageFor(settings, storageId, client);
    storedKey = randomUUID();
    trackObject(storageId, storedKey);
    const stream = Buffer.isBuffer(bytes) ? undefined : bytes.stream();
    try {
      await s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: storedKey,
          ...(Buffer.isBuffer(bytes) ? {Body:bytes} : {Body:stream,ContentLength:bytes.length}) }),
        { abortSignal: AbortSignal.timeout(60000) },
      );
    } finally { stream?.destroy(); }
  }
  if (replacement) {
    await archiveOriginal(client, replacement.id);
    await client.query(
      'UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,cn_ver_no=cn_ver_no+1,rstr_src_ver_no=$5 WHERE artcl_idntfr=$1',
      [
        replacement.id,
        storedKey,
        size,
        checksum,
        replacement.sourceRevision ?? null,
      ],
    );
    // Recreate the extraction job. FK cascades remove every old embedding.
    await client.query('DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1', [
      replacement.id,
    ]);
    if(supportsDocumentText(name))await client.query(
      'INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES ($1)',
      [replacement.id],
    );
    await client.query(
      'INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)',
      [
        user.id,
        replacement.sourceRevision === undefined
          ? 'file.replace'
          : 'file.restore',
        replacement.id,
      ],
    );
    return {
      id: replacement.id,
      size,
      sha256: checksum,
      revision: replacement.revision + 1,
    };
  }
  return registerNewEntry(client,user,parent,name,storageId,storedKey,size,checksum);
}

export async function registerNewEntry(client:pg.PoolClient,user:EntryUser,parent:string,name:string,
  storageId:number,storedKey:string|null,size:number|null,checksum:string|null){
  const {
    rows: [row],
  } = await client.query(
    'INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256,storage_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING artcl_idntfr AS id',
    [user.space_id, parent, name, storedKey, user.id, size, checksum, storageId],
  );
  if (storedKey && supportsDocumentText(name))
    await client.query(
      'INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES ($1)',
      [row.id],
    );
  await client.query(
    'INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)',
    [user.id, storedKey ? 'file.upload' : 'folder.create', row.id],
  );
  return { id: row.id, size, sha256: checksum };
}

// Delay disposal so in-flight downloads can finish. A failed delete is retried.
export async function disposeReplacedObject(
  db: pg.Pool,
  remove: (key: string, storageId: number, tx: pg.PoolClient) => Promise<void>,
) {
  return transaction(db, async (client) => {
    const {
      rows: [row],
    } = await client.query(
      'SELECT storage_id,s3_objt_key FROM objt_del_wait WHERE del_after_dt<=now() ORDER BY del_after_dt LIMIT 1 FOR UPDATE SKIP LOCKED',
    );
    if (!row) return false;
    // The backup client holds the shared session lock while copying its snapshot.
    if (
      !(await client.query('SELECT pg_try_advisory_xact_lock(73041, 16) AS ok'))
        .rows[0].ok
    )
      return false;
    try {
      await remove(row.s3_objt_key, row.storage_id, client);
    } catch {
      // Keep a failing object retryable without starving the rest of the queue.
      await client.query(
        "UPDATE objt_del_wait SET del_after_dt=now()+interval '1 minute' WHERE s3_objt_key=$1 AND storage_id=$2",
        [row.s3_objt_key, row.storage_id],
      );
      console.warn('Object deletion deferred for retry');
      return true;
    }
    await client.query('DELETE FROM objt_del_wait WHERE s3_objt_key=$1 AND storage_id=$2', [
      row.s3_objt_key, row.storage_id,
    ]);
    return true;
  });
}

export async function restoreFileVersion(
  settings: StorageSettings & { db: pg.Pool },
  user: { id: string; space_id: number },
  fileId: string,
  sourceRevision: number,
  expectedRevision: number,
  authorize: (client: pg.PoolClient) => Promise<void>,
) {
  if (
    !Number.isInteger(sourceRevision) ||
    !Number.isInteger(expectedRevision) ||
    sourceRevision < 0 ||
    expectedRevision > 2147483646 ||
    sourceRevision >= expectedRevision
  )
    throw new HttpError(400, '복원할 과거 버전과 현재 버전을 확인하세요.');
  const {
    rows: [file],
  } = await settings.db.query(
    `SELECT artcl_nm,up_artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
     AND s3_objt_key IS NOT NULL AND del_grp_idntfr IS NULL AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}`,
    [fileId, user.space_id],
  );
  if (!file) throw new HttpError(404, '파일을 찾을 수 없습니다.');
  return createEntry(
    settings,
    user,
    file.up_artcl_idntfr,
    file.artcl_nm,
    null,
    authorize,
    { id: fileId, revision: expectedRevision, sourceRevision },
  );
}
