import { archiveOriginal, measureOriginal } from './file-versions.js';
import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type pg from 'pg';
import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import type { Settings } from './drive.js';
import { HttpError, lockSpace, nameOf, transaction } from './drive-db.js';

export const maxFileSize = 30 * 1024 * 1024;
export const sha256 = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');
export function fileName(raw: unknown) {
  const name = nameOf(raw);
  if (
    !['.pdf', '.docx', '.txt', '.md', '.epub'].includes(
      extname(name).toLowerCase(),
    )
  )
    throw new HttpError(400, '지원하지 않는 확장자입니다.');
  return name;
}

export async function createEntry(
  settings: Pick<Settings, 'db' | 's3' | 'bucket'>,
  user: { id: string; space_id: number },
  parent: string,
  name: string,
  bytes: Buffer | null,
  authorize?: (client: pg.PoolClient) => Promise<void>,
  replacement?: { id: string; revision: number },
) {
  const { db, s3, bucket } = settings;
  const checksum = bytes === null ? null : sha256(bytes);
  const size = bytes?.length ?? null;
  let storedKey: string | null = null;
  try {
    return await transaction(db, async (client) => {
      await lockSpace(client, user.space_id);
      if (authorize) await authorize(client);
      const live = await client.query(
        'SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND s3_objt_key IS NULL AND del_grp_idntfr IS NULL',
        [parent, user.space_id],
      );
      if (!live.rowCount)
        throw new HttpError(404, '대상 폴더를 찾을 수 없습니다.');
      const existing = (
        await client.query(
          'SELECT artcl_idntfr AS id,s3_objt_key IS NULL AS folder,file_sz,file_sha256,cn_ver_no,s3_objt_key FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL',
          [parent, name],
        )
      ).rows[0];
      if (replacement) {
        if (
          !existing ||
          existing.folder ||
          existing.id !== replacement.id ||
          !bytes
        )
          throw new HttpError(409, '교체 대상의 이름이나 위치가 바뀌었습니다.');
        if (existing.file_sha256 === null || existing.file_sz === null) {
          const prior = await measureOriginal(s3, bucket, existing.s3_objt_key);
          if (
            (existing.file_sz !== null &&
              Number(existing.file_sz) !== prior.size) ||
            (existing.file_sha256 !== null &&
              existing.file_sha256 !== prior.checksum)
          )
            throw new HttpError(
              409,
              '이전 원본의 무결성을 확인할 수 없습니다.',
            );
          await client.query(
            'UPDATE doc_artcl SET file_sha256=$2,file_sz=$3 WHERE artcl_idntfr=$1',
            [existing.id, prior.checksum, prior.size],
          );
          existing.file_sha256 = prior.checksum;
        }
        if (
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
        if (
          authorize &&
          existing.folder === (bytes === null) &&
          existing.file_sha256 === checksum
        )
          return { id: existing.id, size, sha256: checksum };
        throw new HttpError(409, '같은 이름의 항목이 있습니다.');
      }
      if (bytes !== null) {
        storedKey = randomUUID();
        await s3.send(
          new PutObjectCommand({ Bucket: bucket, Key: storedKey, Body: bytes }),
          { abortSignal: AbortSignal.timeout(60000) },
        );
      }
      if (replacement) {
        await archiveOriginal(client, replacement.id);
        await client.query(
          'UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,cn_ver_no=cn_ver_no+1 WHERE artcl_idntfr=$1',
          [replacement.id, storedKey, size, checksum],
        );
        // Recreate the extraction job. FK cascades remove every old embedding.
        await client.query('DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1', [
          replacement.id,
        ]);
        await client.query(
          'INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES ($1)',
          [replacement.id],
        );
        await client.query(
          "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,'file.replace',$2)",
          [user.id, replacement.id],
        );
        return {
          id: replacement.id,
          size,
          sha256: checksum,
          revision: replacement.revision + 1,
        };
      }
      const {
        rows: [row],
      } = await client.query(
        'INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING artcl_idntfr AS id',
        [user.space_id, parent, name, storedKey, user.id, size, checksum],
      );
      if (storedKey)
        await client.query(
          'INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES ($1)',
          [row.id],
        );
      await client.query(
        'INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)',
        [user.id, storedKey ? 'file.upload' : 'folder.create', row.id],
      );
      return { id: row.id, size, sha256: checksum };
    });
  } catch (error) {
    if (
      storedKey &&
      !(
        await db.query(
          'SELECT 1 FROM doc_artcl WHERE s3_objt_key=$1 UNION ALL SELECT 1 FROM doc_artcl_ver WHERE s3_objt_key=$1',
          [storedKey],
        )
      ).rowCount
    )
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: storedKey }),
      );
    throw error;
  }
}

// Delay disposal so in-flight downloads can finish. A failed delete is retried.
export async function disposeReplacedObject(
  db: pg.Pool,
  remove: (key: string) => Promise<void>,
) {
  return transaction(db, async (client) => {
    const {
      rows: [row],
    } = await client.query(
      'SELECT s3_objt_key FROM objt_del_wait WHERE del_after_dt<=now() ORDER BY del_after_dt LIMIT 1 FOR UPDATE SKIP LOCKED',
    );
    if (!row) return false;
    // The backup client holds the shared session lock while copying its snapshot.
    if (
      !(await client.query('SELECT pg_try_advisory_xact_lock(73041, 16) AS ok'))
        .rows[0].ok
    )
      return false;
    await remove(row.s3_objt_key);
    await client.query('DELETE FROM objt_del_wait WHERE s3_objt_key=$1', [
      row.s3_objt_key,
    ]);
    return true;
  });
}
