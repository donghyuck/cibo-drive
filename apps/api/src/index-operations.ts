import express, { type Request } from 'express';
import type { Settings } from './drive.js';
import { tree, indexState } from './drive-reads.js';
import { HttpError } from './drive-db.js';
import { retryIndex } from './embeddings.js';
import { z } from 'zod';

import { usageSummary } from './embedding-usage.js';
import { sessionAccess } from './evidence-search.js';
import { storageOwnedBy } from './object-storage.js';

export function indexOperations(
  { db, embeddings }: Settings,
  teamSession?: (req: Request) => string,
) {
  const router = express.Router();
  router.use((_req, res, next) => {
    const user = res.locals.user;
    if (!user.space_id || (teamSession && (user.status !== 'active' || user.role !== 'admin')))
      throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    next();
  });
  router.get('/', async (req, res) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483597)
      throw new HttpError(400, '목록 위치를 확인하세요.');
    const root = z.uuid().optional().safeParse(teamSession ? req.query.root : undefined);
    if (!root.success) throw new HttpError(400, '저장소 루트를 확인하세요.');
    const space = res.locals.user.space_id;
    const { rows: [snapshot] } = await db.query(
      tree +
        `, permitted AS (${sessionAccess}), access AS (
          SELECT ($5::text IS NULL OR EXISTS (
            SELECT 1 FROM permitted WHERE status='active' AND space=$1 AND role='admin'
          )) AS allowed,
          ($4::uuid IS NULL OR EXISTS (
            SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND up_artcl_idntfr IS NULL AND s3_objt_key IS NULL
          )) AS root_exists
        ), current_files AS MATERIALIZED (SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.path[1:cardinality(a.path)-1] AS location,
        ${indexState('$2')} AS status,
        CASE WHEN $5::text IS NULL THEN
          CASE WHEN t.prcs_stts_cd='failed' THEN t.fail_rsn
               WHEN t.idx_stts_cd='failed' THEN t.idx_fail_rsn END
        END AS reason
        FROM tree a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND ($4::uuid IS NULL OR a.ids[1]=$4)
          AND (SELECT allowed AND root_exists FROM access)
        ), page AS (
          SELECT f.*, jsonb_array_length(t.srch_sctn_list) AS passages,
            (SELECT count(*)::int FROM doc_sctn_idx i WHERE i.artcl_idntfr=f.id) AS indexed
          FROM current_files f
          LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
          ORDER BY CASE WHEN f.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, f.name, f.id
          LIMIT 51 OFFSET $3
        )
        SELECT access.*,
          coalesce((SELECT json_agg(json_build_object('id',r.artcl_idntfr,'name',s.display_name) ORDER BY s.storage_id)
            FROM tree r JOIN object_storage s USING(storage_id)
            WHERE $5::text IS NOT NULL AND access.allowed
              AND r.up_artcl_idntfr IS NULL AND r.s3_objt_key IS NULL),'[]') AS roots,
          coalesce((SELECT json_agg(page ORDER BY CASE WHEN page.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, page.name,page.id) FROM page),'[]') AS entries,
          coalesce((SELECT json_object_agg(status,total) FROM (
            SELECT status,count(*)::int AS total FROM current_files GROUP BY status
          ) counts),'{}') AS totals
        FROM access`,
      [space, embeddings?.model ?? null, offset, root.data ?? null, teamSession?.(req) ?? null],
    );
    if (!snapshot.allowed) throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    if (!snapshot.root_exists) throw new HttpError(404, '저장소 루트를 찾을 수 없습니다.');
    res.json({
      enabled: Boolean(embeddings),
      currentModel: embeddings?.model ?? null,
      ...(teamSession ? { roots: snapshot.roots } : { usage: await usageSummary(db, space),
        isbnEnrichment: (await db.query('SELECT enabled FROM catalog_isbn_setting WHERE singleton')).rows[0].enabled }),
      totals: snapshot.totals,
      entries: snapshot.entries.slice(0, 50),
      nextOffset: snapshot.entries.length > 50 ? offset + 50 : null,
    });
  });
  if (teamSession) return router;
  router.post('/isbn-enrichment', async (req, res) => {
    const setting = z.strictObject({enabled:z.boolean()}).safeParse(req.body);
    if (!setting.success) throw new HttpError(400, 'ISBN 보강 설정을 확인하세요.');
    await db.query('UPDATE catalog_isbn_setting SET enabled=$1 WHERE singleton',[setting.data.enabled]);
    res.json(setting.data);
  });
  router.post('/:id/retry', async (req, res) => {
    const parsed = z.uuid().safeParse(req.params.id);
    if (!parsed.success) throw new HttpError(400, '파일 ID를 확인하세요.');
    const id = parsed.data,
      space = res.locals.user.space_id;
    if (req.body?.stage === 'extraction') {
      const updated = await db.query(
        `UPDATE doc_artcl_txt t SET prcs_stts_cd='processing',fail_rsn=NULL FROM doc_artcl a
        WHERE a.artcl_idntfr=t.artcl_idntfr AND t.artcl_idntfr=$1 AND a.doc_space_idntfr=$2
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND t.prcs_stts_cd='failed'
        AND ${storageOwnedBy('a.storage_id', '$2')}`,
        [id, space],
      );
      if (updated.rowCount) return res.sendStatus(204);
    } else if (req.body?.stage === 'index') {
      if (!embeddings)
        throw new HttpError(503, '서버에 임베딩 모델을 설정하세요.');
      if (await retryIndex(db, id, space)) return res.sendStatus(204);
    } else throw new HttpError(400, '재시도 단계를 확인하세요.');
    throw new HttpError(
      409,
      '현재 공간의 실패 파일을 확인하고 목록을 새로고침하세요.',
    );
  });
  return router;
}
