import { isRootScopedRequest, scopeRootTransaction } from './root-access.js';
import { HttpError } from './drive-db.js';
import { storageOwnedBy } from './object-storage.js';
import type pg from 'pg';
import { createHash } from 'node:crypto';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';

export async function measureOriginal(
  s3: S3Client,
  bucket: string,
  key: string,
) {
  const result = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    {
      abortSignal: AbortSignal.timeout(60_000),
    },
  );
  if (!result.Body) throw new Error('이전 원본을 확인할 수 없습니다.');
  const digest = createHash('sha256');
  let size = 0;
  for await (const chunk of result.Body as AsyncIterable<Buffer>) {
    digest.update(chunk);
    size += chunk.length;
  }
  if (result.ContentLength !== undefined && result.ContentLength !== size)
    throw new Error('이전 원본의 전송 크기가 일치하지 않습니다.');
  return { size, checksum: digest.digest('hex') };
}

// Caller serializes history writers across spaces before inserting the displaced
// version. Both retention limits cover immutable historical objects only.
export async function pruneHistory(
  client: pg.PoolClient,
  fileId: string,
  byteLimit = 1024 ** 3,
) {
  const unpinned=`NOT EXISTS (SELECT FROM ai_job_file p JOIN ai_job j ON j.id=p.job_id
    WHERE p.file_id=doc_artcl_ver.artcl_idntfr AND p.base_version=doc_artcl_ver.cn_ver_no
      AND j.active_until>now() AND j.closed_at IS NULL AND j.explicit_job)`;
  await client.query(
    `
    WITH excess AS (
      SELECT cn_ver_no FROM doc_artcl_ver WHERE artcl_idntfr=$1
      ORDER BY cn_ver_no DESC OFFSET (SELECT history_count FROM doc_space JOIN doc_artcl USING(doc_space_idntfr) WHERE artcl_idntfr=$1)
    ), removed AS (
      DELETE FROM doc_artcl_ver WHERE artcl_idntfr=$1 AND cn_ver_no IN (SELECT cn_ver_no FROM excess) AND ${unpinned}
      RETURNING storage_id,s3_objt_key
    ) INSERT INTO objt_del_wait(storage_id,s3_objt_key) SELECT storage_id,s3_objt_key::text FROM removed`,
    [fileId],
  );
  // Space-wide version retention is a backend invariant: an authorized file
  // replacement must not change the global eviction threshold due to row visibility.
  const scoped=isRootScopedRequest();
  if (scoped) await client.query('SET LOCAL ROLE NONE');
  await client.query(
    `
    WITH newest AS (
      SELECT bckp_sn, sum(file_sz) OVER (ORDER BY bckp_sn DESC) AS used FROM doc_artcl_ver
    ), removed AS (
      DELETE FROM doc_artcl_ver WHERE bckp_sn IN (SELECT bckp_sn FROM newest WHERE used > $1) AND ${unpinned}
      RETURNING storage_id,s3_objt_key
    ) INSERT INTO objt_del_wait(storage_id,s3_objt_key) SELECT storage_id,s3_objt_key::text FROM removed`,
    [byteLimit],
  );
  if (scoped) await scopeRootTransaction(client);
}

export async function archiveOriginal(client: pg.PoolClient, fileId: string) {
  // Under READ COMMITTED, the next statement sees every earlier writer's commit.
  await client.query('LOCK TABLE doc_artcl_ver IN SHARE ROW EXCLUSIVE MODE');
  await client.query(
    `
    INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,storage_id,s3_objt_key,file_sz,file_sha256,creatr_acnt_idntfr,reg_dt)
    SELECT a.artcl_idntfr,a.cn_ver_no,a.storage_id,a.s3_objt_key,a.file_sz,a.file_sha256,
      CASE WHEN a.cn_ver_no=0 THEN a.creatr_acnt_idntfr ELSE h.oprtr_acnt_idntfr END,
      CASE WHEN a.cn_ver_no=0 THEN coalesce(a.reg_dt,h.rcd_dt) ELSE h.rcd_dt END
    FROM doc_artcl a LEFT JOIN LATERAL (
      SELECT oprtr_acnt_idntfr,rcd_dt FROM chg_hstry WHERE trgt_idntfr=a.artcl_idntfr
      AND ((a.cn_ver_no=0 AND job_type_cd='file.upload') OR (a.cn_ver_no>0 AND job_type_cd IN ('file.replace','file.restore')))
      ORDER BY chg_hstry_sn DESC LIMIT 1
    ) h ON true WHERE a.artcl_idntfr=$1`,
    [fileId],
  );
  await pruneHistory(client, fileId);
}

export async function listFileVersions(
  db: pg.Pool,
  space: number,
  fileId: string,
  ai=false,
) {
  const { rows } = await db.query(
    `
    WITH file AS (
      SELECT * FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
      AND s3_objt_key IS NOT NULL AND del_grp_idntfr IS NULL ${ai?"AND ai_allowed($2,$1,'read')":''}
      AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}
    ), versions AS (
      SELECT cn_ver_no AS revision, file_sz::float8 AS size,file_sha256 AS sha256,
        CASE WHEN cn_ver_no=0 THEN creatr_acnt_idntfr ELSE h.oprtr_acnt_idntfr END AS author,
        CASE WHEN cn_ver_no=0 THEN coalesce(reg_dt,h.rcd_dt) ELSE h.rcd_dt END AS at,true AS current
      FROM file LEFT JOIN LATERAL (
        SELECT oprtr_acnt_idntfr,rcd_dt FROM chg_hstry WHERE trgt_idntfr=file.artcl_idntfr
        AND ((cn_ver_no=0 AND job_type_cd='file.upload') OR (cn_ver_no>0 AND job_type_cd IN ('file.replace','file.restore')))
        ORDER BY chg_hstry_sn DESC LIMIT 1
      ) h ON true
      UNION ALL
      SELECT v.cn_ver_no,v.file_sz::float8,v.file_sha256,v.creatr_acnt_idntfr,v.reg_dt,false
      FROM doc_artcl_ver v JOIN file USING(artcl_idntfr)
      WHERE ${storageOwnedBy('v.storage_id', '$2')}
    ) SELECT revision,size,sha256,at,current, a.user_eml_addr AS "authorEmail"
      FROM versions LEFT JOIN user_acnt a ON a.acnt_idntfr=versions.author ORDER BY revision DESC`,
    [fileId, space],
  );
  if (!rows.length) throw new HttpError(404, '파일을 찾을 수 없습니다.');
  return { fileId, currentRevision: Number(rows[0].revision), versions: rows };
}
