import express from 'express';
import type { Settings } from './drive.js';
import { tree } from './drive-reads.js';
import { HttpError } from './drive-db.js';
import { retryIndex } from './embeddings.js';
import { z } from 'zod';

import { usageSummary } from './embedding-usage.js';

export function indexOperations({ db, embeddings }: Settings) {
  const router = express.Router();
  router.use((_req, res, next) => {
    if (!res.locals.user.space_id)
      throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    next();
  });
  router.get('/', async (req, res) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483597)
      throw new HttpError(400, '목록 위치를 확인하세요.');
    const { rows: [snapshot] } = await db.query(
      tree +
        `, current_files AS MATERIALIZED (SELECT a.artcl_idntfr AS id,a.artcl_nm AS name,a.path[1:cardinality(a.path)-1] AS location,
        CASE
          WHEN t.prcs_stts_cd='failed' THEN 'extraction_failed'
          WHEN t.prcs_stts_cd='empty' THEN 'empty'
          WHEN t.prcs_stts_cd IS NULL THEN 'missing'
          WHEN t.prcs_stts_cd='processing' THEN 'extracting'
          WHEN t.srch_sctn_list IS NULL THEN 'splitting'
          WHEN t.idx_stts_cd='failed' THEN 'failed'
          WHEN $2::text IS NULL THEN 'disabled'
          WHEN t.idx_stts_cd='ready' AND t.idx_mdl_nm=$2 THEN 'ready'
          WHEN t.idx_mdl_nm IS NOT NULL AND t.idx_mdl_nm<>$2 THEN 'model_changed'
          ELSE 'pending'
        END AS status,
        CASE WHEN t.prcs_stts_cd='failed' THEN t.fail_rsn
             WHEN t.idx_stts_cd='failed' THEN t.idx_fail_rsn END AS reason
        FROM tree a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL
        ), page AS (
          SELECT f.*, jsonb_array_length(t.srch_sctn_list) AS passages,
            (SELECT count(*)::int FROM doc_sctn_idx i WHERE i.artcl_idntfr=f.id) AS indexed
          FROM current_files f
          LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
          ORDER BY CASE WHEN f.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, f.name, f.id
          LIMIT 51 OFFSET $3
        )
        SELECT coalesce((SELECT json_agg(page ORDER BY CASE WHEN page.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, page.name,page.id) FROM page),'[]') AS entries,
          coalesce((SELECT json_object_agg(status,total) FROM (
            SELECT status,count(*)::int AS total FROM current_files GROUP BY status
          ) counts),'{}') AS totals`,
      [res.locals.user.space_id, embeddings?.model ?? null, offset],
    );
    res.json({
      enabled: Boolean(embeddings),
      currentModel: embeddings?.model ?? null,
      usage: await usageSummary(db, res.locals.user.space_id),
      totals: snapshot.totals,
      entries: snapshot.entries.slice(0, 50),
      nextOffset: snapshot.entries.length > 50 ? offset + 50 : null,
    });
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
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND t.prcs_stts_cd='failed'`,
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
