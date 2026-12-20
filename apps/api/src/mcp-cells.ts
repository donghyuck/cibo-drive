import { z } from 'zod';
import type pg from 'pg';
import { extname } from 'node:path';
import { writer } from './mcp-write.js';
import { jobFor, track } from './ai-job-log.js';
import { aiTree } from './drive-reads.js';
import { requireAi } from './ai-folders.js';
import { HttpError, transaction } from './drive-db.js';
import { createEntry } from './drive-create.js';
import { requireStorageWrite } from './object-storage.js';
import { load, merge } from './mcp-rework.js';
import type { Settings } from './drive.js';
const value = z.union([
  z.string().min(1).max(256),
  z.number().finite().min(-1e12).max(1e12),
]);
export const cellsInput = z.object({
  jobId: z.uuid().optional(),
  parentId: z.uuid(),
  fileId: z.uuid(),
  name: z.string().max(200),
  revision: z.number().int().nonnegative(),
  cells: z
    .array(
      z.object({
        sheet: z.string().min(1).max(31),
        cell: z.string().regex(/^[A-Z]{1,3}[1-9][0-9]{0,6}$/),
        expected: value,
        value,
      }),
    )
    .min(1)
    .max(20),
});
class Advanced extends Error {}
let running = false;
export async function applyCells(
  settings: Settings,
  hash: string,
  input: z.infer<typeof cellsInput>,
) {
  if (running)
    throw new HttpError(
      429,
      '다른 스프레드시트를 처리하고 있습니다. 잠시 후 다시 시도하세요.',
    );
  if (!['.xlsx', '.xlsm'].includes(extname(input.name).toLowerCase()))
    throw new HttpError(400, 'XLSX 또는 XLSM만 가능합니다.');
  running = true;
  try {
    const { db } = settings;
    const { revision, fileId, parentId, name } = input;
    let jobId = input.jobId;
    const actor = await writer(db, hash, false, 'edit');
    async function check(c: pg.PoolClient) {
      const active = await writer(c, hash, true, 'edit');
      if (active.id !== actor.id || active.space_id !== actor.space_id)
        throw new HttpError(403, '팀 연결을 확인하세요.');
      await requireAi(c, active.space_id, fileId, 'update');
      const {
        rows: [file],
      } = await c.query(
        aiTree +
          ` SELECT a.storage_id,a.cn_ver_no AS revision,a.s3_objt_key AS key,a.file_sz AS size,a.file_sha256 AS hash,
    v.s3_objt_key AS old_key,v.file_sz AS old_size,v.file_sha256 AS old_hash FROM tree a LEFT JOIN doc_artcl_ver v
    ON v.artcl_idntfr=a.artcl_idntfr AND v.cn_ver_no=$5 AND v.storage_id=a.storage_id
    WHERE a.artcl_idntfr=$2 AND a.artcl_nm=$3 AND a.up_artcl_idntfr=$4 AND a.s3_objt_key IS NOT NULL`,
        [active.space_id, fileId, name, parentId, revision],
      );
      if (!file)
        throw new HttpError(409, '파일 이름이나 위치가 변경되었습니다.');
      return file;
    }
    for (let count = 0; count <= 3; count++) {
      const snapshot = await transaction(db, async (c) => {
        const file = await check(c);
        const delta = file.revision - revision;
        if (delta < 0 || delta > 3 || (delta && !file.old_key))
          throw new HttpError(
            409,
            '기준 버전을 다시 확인하세요. 사용자 확인이 필요합니다.',
          );
        if (
          !file.hash ||
          Number(file.size) > 4194304 ||
          Number(file.old_size) > 4194304
        )
          throw new HttpError(
            413,
            '셀 편집은 체크섬이 있는 4 MiB 이하 파일만 지원합니다.',
          );
        jobId = await jobFor(c, actor, jobId);
        await c.query(
          'INSERT INTO ai_job_file(job_id,file_id,base_version) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [jobId, fileId, revision],
        );
        if (
          delta &&
          !(
            await c.query(
              'UPDATE ai_job_file SET attempts=attempts+1 WHERE job_id=$1 AND file_id=$2 AND attempts<3',
              [jobId, fileId],
            )
          ).rowCount
        )
          throw new HttpError(
            409,
            '재작업 한도에 도달했습니다. 사용자 확인이 필요합니다.',
          );
        return {
          ...file,
          generation: await requireStorageWrite(
            c,
            file.storage_id,
            actor.space_id,
          ),
        };
      });
      const current = await load(settings, snapshot.storage_id, snapshot);
      const base =
        snapshot.revision === revision
          ? current
          : await load(settings, snapshot.storage_id, {
              key: snapshot.old_key,
              size: snapshot.old_size,
              hash: snapshot.old_hash,
            });
      const output = await merge('cells', [
        base,
        Buffer.from(JSON.stringify(input.cells)),
        current,
      ]);
      try {
        const verify = async (c: pg.PoolClient) => {
          const fresh = await check(c);
          if (fresh.revision !== snapshot.revision) throw new Advanced();
          if (
            fresh.hash !== snapshot.hash ||
            fresh.key !== snapshot.key ||
            fresh.storage_id !== snapshot.storage_id
          )
            throw new HttpError(409, '저장 원본이 변경되었습니다.');
          await track(c, actor, jobId);
        };
        if (!Buffer.isBuffer(output)) {
          await transaction(db, verify);
          return {
            saved: false,
            jobId,
            code: output.code,
            locations: output.locations ?? [],
            currentRevision: snapshot.revision,
            nextAction:
              output.code === 'CONTENT_CONFLICT'
                ? 'ask_user'
                : 'save_separate_copy',
          };
        }
        const result = await createEntry(
          settings,
          actor,
          parentId,
          name,
          output,
          verify,
          { id: fileId, revision: snapshot.revision },
          { storageId: snapshot.storage_id, generation: snapshot.generation },
        );
        return {
          ...result,
          jobId,
          saved: true,
          appliedToRevision: snapshot.revision,
          reworked: snapshot.revision !== revision,
        };
      } catch (e) {
        if (!(e instanceof Advanced)) throw e;
      }
    }
    throw new HttpError(
      409,
      '원본이 계속 변경되어 중단했습니다. 사용자 확인이 필요합니다.',
    );
  } finally {
    running = false;
  }
}
