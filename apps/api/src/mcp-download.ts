import { randomBytes } from 'node:crypto';
import type { Settings } from './drive.js';
import { sha256 } from './drive-create.js';
import { HttpError, transaction } from './drive-db.js';
import { aiTree as tree } from './drive-reads.js';

const active = ` FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
  JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr)
  WHERE t.original_read_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL
    AND a.acnt_stts_cd='active' AND t.doc_space_idntfr=$1`;

export async function prepareDownload(
  { db, origin }: Settings,
  space: number,
  hash: string,
  fileId: string,
  revision?: number,
) {
  const token = randomBytes(32).toString('base64url');
  return transaction(db, async (c) => {
    const {
      rows: [grant],
    } = await c.query(
      'SELECT t.tkn_idntfr AS id' +
        active +
        ' AND t.tkn_sha256=$2 FOR UPDATE OF t',
      [space, hash],
    );
    if (!grant) throw new HttpError(403, '원본 다운로드 권한이 없습니다.');
    await c.query('DELETE FROM mcp_download_request WHERE expires_at<=now()');
    const {
      rows: [quota],
    } = await c.query(
      'SELECT count(*) FROM mcp_download_request WHERE token_id=$1',
      [grant.id],
    );
    if (Number(quota.count) >= 100)
      throw new HttpError(
        429,
        '대기 중인 다운로드가 많습니다. 잠시 후 다시 시도하세요.',
      );
    const {
      rows: [file],
    } = await c.query(
      tree +
        `
      SELECT artcl_nm AS name, cn_ver_no AS revision, storage_id, s3_objt_key,
             file_sha256 AS sha256, file_sz::float8 AS size
      FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NOT NULL`,
      [space, fileId],
    );
    if (!file) throw new HttpError(404, '파일을 찾을 수 없습니다.');
    if (revision !== undefined && revision !== file.revision)
      throw new HttpError(409, '파일 버전이 바뀌었습니다.');
    await c.query(
      `INSERT INTO mcp_download_request(ticket_hash,token_id,file_id,revision,storage_id,object_key)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        sha256(token),
        grant.id,
        fileId,
        file.revision,
        file.storage_id,
        file.s3_objt_key,
      ],
    );
    return {
      downloadUrl: origin + '/api/mcp-downloads',
      method: 'GET',
      downloadToken: token,
      expiresInSeconds: 120,
      fileId,
      name: file.name,
      revision: file.revision,
      size: file.size,
      sha256: file.sha256,
    };
  });
}

export async function consumeDownload({ db }: Settings, token: string) {
  // A concurrent request must never be able to redeem the same ticket twice.
  const {
    rows: [ticket],
  } = await db.query(
    `
    DELETE FROM mcp_download_request d USING mcp_acs_tkn t
    WHERE d.ticket_hash=$1 AND d.expires_at>now() AND d.token_id=t.tkn_idntfr
    RETURNING d.*,t.doc_space_idntfr AS space`,
    [sha256(token)],
  );
  if (!ticket) throw new HttpError(403, '다운로드 승인이 유효하지 않습니다.');
  const {
    rows: [file],
  } = await db.query(
    tree +
      `
    SELECT f.storage_id, f.s3_objt_key AS object_key, f.artcl_nm AS name, s.display_name AS storage_name
    FROM tree f JOIN object_storage s USING(storage_id)
    WHERE f.artcl_idntfr=$2 AND f.cn_ver_no=$3 AND f.storage_id=$4 AND f.s3_objt_key=$5
      AND EXISTS (SELECT 1 ${active} AND t.tkn_idntfr=$6 AND drive_root_allowed(t.acnt_idntfr,t.doc_space_idntfr,f.storage_id,'read'))`,
    [
      ticket.space,
      ticket.file_id,
      ticket.revision,
      ticket.storage_id,
      ticket.object_key,
      ticket.token_id,
    ],
  );
  if (!file) throw new HttpError(403, '파일 또는 접근 권한이 변경되었습니다.');
  return file;
}
