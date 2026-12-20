import { requireAi } from './ai-folders.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extname } from 'node:path';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { HttpError, transaction, lockSpace } from './drive-db.js';
import {
  discardUncommittedObject,
  sha256,
  writeEntry,
  type StoredObject,
} from './drive-create.js';
import {
  storageFor,
  storageOwnedBy,
  requireStorageWrite,
} from './object-storage.js';
import { aiTree } from './drive-reads.js';
import { MiB } from './upload-policy.js';

const limit = 16 * MiB;
const python =
  process.env.CIBO_EXTRACT_PYTHON ||
  fileURLToPath(new URL('../extraction/.venv/bin/python', import.meta.url));
const script = fileURLToPath(
  new URL('../extraction/rework.py', import.meta.url),
);
const textFormats = new Set([
  '.txt',
  '.md',
  '.csv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.java',
  '.css',
  '.html',
  '.sql',
  '.xml',
  '.yaml',
  '.yml',
  '.json',
  '.go',
  '.rs',
  '.sh',
  '.kt',
  '.c',
  '.cpp',
  '.h',
]);
type Ticket = {
  id: string;
  space_id: number;
  storage_id: number;
  write_generation: number;
  up_artcl_idntfr: string;
  artcl_nm: string;
  repl_artcl_idntfr: string;
  prev_ver_no: number;
  job_id: string;
  base_sha256: string;
  fallback_name: string | null;
};
type Source = { key: string; hash: string; size: string };
type ReworkIssue = {
  code:
    'COPY_REQUIRED' | 'CONTENT_CONFLICT' | 'RETRY_LIMIT' | 'BASE_UNAVAILABLE';
  locations?: unknown[];
  count?: number;
};

export async function load(settings: Settings, storageId: number, source: Source) {
  const { s3, bucket } = await storageFor(settings, storageId);
  const object = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: source.key }),
    { abortSignal: AbortSignal.timeout(30000) },
  );
  if (
    !object.Body ||
    object.ContentLength !== Number(source.size) ||
    object.ContentLength > limit
  ) {
    if (object.Body && 'destroy' in object.Body) object.Body.destroy();
    throw new HttpError(409, '보관 원본 크기를 확인하세요.');
  }
  const bytes = Buffer.from(await object.Body.transformToByteArray());
  if (sha256(bytes) !== source.hash)
    throw new HttpError(409, '보관 원본의 체크섬이 다릅니다.');
  return bytes;
}

export async function merge(
  mode: string,
  parts: Buffer[],
  decisions?: Record<string, string>,
): Promise<Buffer | ReworkIssue> {
  const child = spawn(
    python,
    ['-I', script, mode, ...parts.map((p) => String(p.length))],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
      timeout: 15000,
      killSignal: 'SIGKILL',
    },
  );
  const closed = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  child.stdin.on('error', () => child.kill());
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit + 3) child.kill('SIGKILL');
    else chunks.push(chunk);
  });
  for (const part of parts) child.stdin.write(part);
  child.stdin.end(JSON.stringify(decisions ?? {}));
  if (!(await closed))
    throw new HttpError(
      503,
      '재작업을 완료하지 못했습니다. 원본은 그대로입니다.',
    );
  const result = Buffer.concat(chunks);
  if (result.subarray(0, 3).toString() === 'OK\n') return result.subarray(3);
  return JSON.parse(result.toString());
}

export async function saveWithRework(
  settings: Settings,
  item: Ticket,
  digest: string,
  draft: Buffer,
  authorize: (c: pg.PoolClient) => Promise<void>,
  review?: { revision: number; choices: Record<string, string> },
) {
  const { db } = settings;
  const id = item.repl_artcl_idntfr;
  const base = item.prev_ver_no;
  const storage = item.storage_id;
  const reservation = { storageId: storage, generation: item.write_generation };
  const extension = extname(item.artcl_nm).toLowerCase();
  const mode = textFormats.has(extension)
    ? 'text'
    : ['.xlsx', '.xlsm'].includes(extension)
      ? 'workbook'
      : null;
  async function inspect(c: pg.PoolClient) {
    await authorize(c);
    await requireStorageWrite(c, storage, item.space_id, reservation);
    const {
      rows: [file],
    } = await c.query(
      aiTree +
        `
     SELECT f.cn_ver_no AS revision, f.s3_objt_key AS key,f.file_sha256 AS hash,f.file_sz AS size,
       v.s3_objt_key AS base_key,v.file_sha256 AS base_hash,v.file_sz AS base_size,
       u.saved_result
     FROM tree f JOIN mcp_upld_req u ON u.req_sha256=$6 AND f.artcl_idntfr=u.repl_artcl_idntfr
     LEFT JOIN doc_artcl_ver v ON v.artcl_idntfr=f.artcl_idntfr AND v.cn_ver_no=u.prev_ver_no
       AND v.storage_id=f.storage_id AND ${storageOwnedBy('v.storage_id', '$1')}
     WHERE f.artcl_idntfr=$2 AND f.up_artcl_idntfr=$3 AND f.artcl_nm=$4 AND f.storage_id=$5
       AND f.s3_objt_key IS NOT NULL`,
      [item.space_id, id, item.up_artcl_idntfr, item.artcl_nm, storage, digest],
    );
    if (!file)
      throw new HttpError(
        409,
        '파일 경로나 저장소가 변경됐습니다. 다시 확인하세요.',
      );
    return file;
  }
  let original: Buffer | undefined;

  for (;;) {
    const snapshot = await transaction(db, inspect);
    if (snapshot.saved_result)
      return { status: 200, body: snapshot.saved_result };
    const latest = snapshot.revision;
    const delta = latest - base;
    const hold = (issue: ReworkIssue) => ({
      status: 409,
      body: {
        ...issue,
        fileId: id,
        baseRevision: base,
        currentRevision: latest,
        saved: false,
        error:
          issue.code === 'CONTENT_CONFLICT'
            ? '같은 부분이 변경됐습니다. 충돌한 위치만 사용자에게 확인하세요.'
            : issue.code === 'RETRY_LIMIT'
              ? '원본이 계속 변경되어 재작업을 중단했습니다. 사용자 확인이 필요합니다.'
              : '안전하게 병합할 수 없습니다. 원본을 보존하고 별도 수정본을 만드세요.',
        nextAction:
          issue.code === 'COPY_REQUIRED' || issue.code === 'BASE_UNAVAILABLE'
            ? 'save_separate_copy'
            : 'ask_user',
      },
    });
    if (review && review.revision !== latest)
      throw new HttpError(
        409,
        '검토 중 원본이 변경되었습니다. 다시 검토하세요.',
      );
    if (delta > 3) return hold({ code: 'RETRY_LIMIT' });
    if (
      delta < 0 ||
      item.base_sha256 !== (delta ? snapshot.base_hash : snapshot.hash)
    )
      return hold({ code: 'BASE_UNAVAILABLE' });
    let output = draft;
    let issue: ReworkIssue | undefined;
    if (delta > 0) {
      if (!review && item.job_id) {
        const attempt = await db.query(
          'UPDATE ai_job_file SET attempts=attempts+1 WHERE job_id=$1 AND file_id=$2 AND attempts<3 RETURNING attempts',
          [item.job_id, id],
        );
        if (!attempt.rowCount) return hold({ code: 'RETRY_LIMIT' });
      }
      if (
        !mode ||
        Math.max(
          draft.length,
          Number(snapshot.size),
          Number(snapshot.base_size),
        ) > limit
      ) {
        issue = { code: 'COPY_REQUIRED' };
      } else {
        original ??= await load(settings, storage, {
          key: snapshot.base_key,
          hash: snapshot.base_hash,
          size: snapshot.base_size,
        });
        const current = await load(settings, storage, snapshot);
        const merged = await merge(
          mode,
          [original, draft, current],
          review?.choices,
        );
        if (Buffer.isBuffer(merged)) output = merged;
        else issue = merged;
      }
    }
    let staged: StoredObject | undefined;
    try {
      const result = await transaction(db, async (c) => {
        await lockSpace(c, item.space_id);
        const fresh = await inspect(c);
        if (fresh.saved_result)
          return { status: 200, body: fresh.saved_result };
        if (fresh.revision !== latest) return null;
        if (fresh.key !== snapshot.key || fresh.hash !== snapshot.hash)
          return hold({ code: 'BASE_UNAVAILABLE' });
        const copy =
          issue?.code === 'COPY_REQUIRED' ? item.fallback_name : null;
        if (issue && !copy) {
          if (issue.code === 'CONTENT_CONFLICT' && !review) {
            const stored = await c.query(
              `UPDATE mcp_upld_req SET conflict=$2,conflict_bytes=$3,conflict_id=gen_random_uuid() WHERE req_sha256=$1 RETURNING conflict_id`,
              [digest, { ...issue, revision: latest }, draft],
            );
            return {
              ...hold(issue),
              body: {
                ...hold(issue).body,
                reviewId: stored.rows[0].conflict_id,
                jobId: item.job_id,
                reviewUrl:
                  settings.origin + '/?aiReview=' + stored.rows[0].conflict_id,
              },
            };
          }
          return hold(issue);
        }
        if (copy)
          await requireAi(c, item.space_id, item.up_artcl_idntfr, 'create');
        const saved = await writeEntry(
          c,
          settings,
          item,
          item.up_artcl_idntfr,
          copy ?? item.artcl_nm,
          output,
          (storageId, key) => {
            staged = { storageId, key };
          },
          copy ? undefined : { id, revision: latest },
          reservation,
          !copy,
        );
        const receipt = copy
          ? {
              ...saved,
              baseRevision: base,
              savedAsCopy: true,
              name: copy,
              originalId: id,
              currentRevision: latest,
              reworked: false,
            }
          : {
              ...saved,
              baseRevision: base,
              appliedToRevision: latest,
              reworked: delta > 0,
            };
        await c.query(
          'UPDATE mcp_upld_req SET saved_result=$2,conflict=NULL,conflict_bytes=NULL,conflict_id=NULL WHERE req_sha256=$1',
          [digest, receipt],
        );
        return { status: 200, body: receipt };
      });
      if (result) return result;
    } catch (error) {
      if (staged) await discardUncommittedObject(settings, staged);
      throw error;
    }
  }
}
