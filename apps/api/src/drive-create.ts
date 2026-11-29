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
          'SELECT artcl_idntfr AS id,s3_objt_key IS NULL AS folder,file_sha256 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL',
          [parent, name],
        )
      ).rows[0];
      if (existing) {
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
        await db.query('SELECT 1 FROM doc_artcl WHERE s3_objt_key=$1', [
          storedKey,
        ])
      ).rowCount
    )
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: storedKey }),
      );
    throw error;
  }
}
