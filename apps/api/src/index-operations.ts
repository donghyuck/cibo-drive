import express, { type Request } from 'express';
import type { Settings } from './drive.js';
import { tree, indexState } from './drive-reads.js';
import {documentExtensions} from './drive-create.js';
import { HttpError, lockSpace, transaction } from './drive-db.js';
import { retryIndex } from './embeddings.js';
import { z } from 'zod';

import { dailyUsage, usageSummary } from './embedding-usage.js';
import { sessionAccess } from './evidence-search.js';
import { storageOwnedBy } from './object-storage.js';

// a is the current, accessible original. Never infer encryption from a filename.
const supported = "lower(substring(a.artcl_nm from '[.][^.]+$')) = ANY(ARRAY[" +
  documentExtensions.map(ext=>"'"+ext+"'").join(',')+"])";
const encrypted = "t.prcs_stts_cd='failed' AND t.fail_rsn IN ('암호화된 문서입니다.','암호화된 PDF입니다.')";
const statusSql = `CASE
  WHEN ${encrypted} THEN 'encrypted'
  WHEN t.prcs_stts_cd='empty' AND lower(a.artcl_nm) LIKE '%.pdf' THEN 'ocr'
  WHEN t.prcs_stts_cd IS NULL AND ${supported} THEN 'unindexed'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) ~ '[.](jpg|jpeg|png|tif|tiff|bmp|webp)$' THEN 'ocr'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) LIKE '%.hwp' THEN 'hwp'
  WHEN t.prcs_stts_cd IS NULL AND lower(a.artcl_nm) ~ '[.](zip|7z|rar|tar|gz)$' THEN 'archive'
  ELSE ${indexState('$2')} END`;
const batch=z.object({root:z.uuid().optional(),items:z.array(z.object({
  id:z.uuid(),revision:z.number().int().nonnegative(),status:z.enum(['unindexed','extraction_failed','failed'])
}).strict()).min(1).max(500)}).strict();

export function indexOperations(
  settings: Settings,
  teamSession?: (req: Request) => string,
) {
  const {db}=settings;
  const router = express.Router();
  router.use((_req, res, next) => {
    const user = res.locals.user;
    if (!user.space_id || (teamSession && (user.status !== 'active' || user.role !== 'admin')))
      throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    next();
  });
  if(!teamSession)router.get('/usage',async(_req,res)=>{
    res.set('Cache-Control','private, no-store').json({usage:await usageSummary(db,res.locals.user.space_id),daily:await dailyUsage(db,res.locals.user.space_id)});
  });
  router.get('/', async (req, res) => {
    const {embeddings}=settings;
    const size=z.enum(['20','50','100']).default('50').safeParse(req.query.limit);
    if(!size.success)throw new HttpError(400,'페이지 크기를 확인하세요.');
    const limit=Number(size.data);
    const statuses = z.array(z.enum(['ready','pending','extracting','splitting','model_changed',
      'failed','extraction_failed','empty','missing','disabled','unindexed','ocr','hwp','archive','encrypted'])).min(1).max(15).optional()
      .safeParse(typeof req.query.status === 'string' ? req.query.status.split(',') : req.query.status);
    if (!statuses.success) throw new HttpError(400,'색인 상태를 확인하세요.');
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483597)
      throw new HttpError(400, '목록 위치를 확인하세요.');
    const root = z.uuid().optional().safeParse(req.query.root);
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
        ), current_files AS MATERIALIZED (SELECT a.artcl_idntfr AS id,a.cn_ver_no AS revision,a.artcl_nm AS name,a.path[1:cardinality(a.path)-1] AS location,
        ${statusSql} AS status,
        CASE WHEN $5::text IS NULL THEN
          CASE WHEN t.prcs_stts_cd='failed' THEN t.fail_rsn
               WHEN t.idx_stts_cd='failed' THEN t.idx_fail_rsn END
        END AS reason
        FROM tree a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND ($4::uuid IS NULL OR a.ids[1]=$4)
          AND (SELECT allowed AND root_exists FROM access)
        ), selected AS MATERIALIZED (
          SELECT * FROM current_files
          WHERE $7::text[] IS NULL OR status=ANY($7::text[])
          ORDER BY CASE WHEN status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, name, id
          LIMIT $6 OFFSET $3
        ), page AS (
          SELECT f.*, jsonb_array_length(t.srch_sctn_list) AS passages,
            (SELECT count(*)::int FROM doc_sctn_idx i WHERE i.artcl_idntfr=f.id) AS indexed
          FROM selected f
          LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=f.id
          ORDER BY CASE WHEN f.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, f.name, f.id

        )
        SELECT access.*,
          coalesce((SELECT json_agg(json_build_object('id',r.artcl_idntfr,'name',s.display_name) ORDER BY s.storage_id)
            FROM tree r JOIN object_storage s USING(storage_id)
            WHERE access.allowed
              AND r.up_artcl_idntfr IS NULL AND r.s3_objt_key IS NULL),'[]') AS roots,
          coalesce((SELECT json_agg(page ORDER BY CASE WHEN page.status IN ('extraction_failed','failed') THEN 0 ELSE 1 END, page.name,page.id) FROM page),'[]') AS entries,
          coalesce((SELECT json_object_agg(status,total) FROM (
            SELECT status,count(*)::int AS total FROM current_files GROUP BY status
          ) counts),'{}') AS totals
        FROM access`,
      [space, embeddings?.model ?? null, offset, root.data ?? null, teamSession?.(req) ?? null,limit+1,statuses.data ?? null],
    );
    if (!snapshot.allowed) throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    if (!snapshot.root_exists) throw new HttpError(404, '저장소 루트를 찾을 수 없습니다.');
    res.set('Cache-Control','private, no-store').json({
      enabled: Boolean(embeddings),
      currentModel: embeddings?.model ?? null,
      roots: snapshot.roots,
      ...(teamSession || req.query.view==='index'?{}:{usage: await usageSummary(db, space),
        isbnEnrichment: (await db.query('SELECT enabled FROM catalog_isbn_setting WHERE singleton')).rows[0].enabled }),
      totals: snapshot.totals,
      entries: snapshot.entries.slice(0, limit),
      nextOffset: snapshot.entries.length > limit ? offset + limit : null,
    });
  });
  if (teamSession) return router;
  router.post('/reprocess',async(req,res)=>{
    const parsed=batch.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,'재처리할 문서를 1~500개 선택하세요.');
    const {items,root}=parsed.data;
    const ids=items.map(i=>i.id);
    if(new Set(ids).size!==items.length)throw new HttpError(400,'중복된 문서입니다.');
    const space=res.locals.user.space_id;
    const queued=await transaction(db,async client=>{
      await lockSpace(client,space);
      const {rows}=await client.query(tree+`
        SELECT a.artcl_idntfr AS id,a.cn_ver_no AS revision,${statusSql} AS status
        FROM tree a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND a.artcl_idntfr=ANY($3::uuid[])
        AND ($4::uuid IS NULL OR a.ids[1]=$4) AND ${supported}`,
        [space,settings.embeddings?.model??null,ids,root??null]);
      const selected=new Map(items.map(i=>[i.id,i]));
      const eligible=rows.filter(r=>selected.get(r.id)?.revision===r.revision&&selected.get(r.id)?.status===r.status);
      const by=(status:string)=>eligible.filter(r=>r.status===status).map(r=>r.id);
      const created=await client.query(`INSERT INTO doc_artcl_txt(artcl_idntfr)
        SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING`,[by('unindexed')]);
      const retried=await client.query(`UPDATE doc_artcl_txt t SET prcs_stts_cd='processing',fail_rsn=NULL
        WHERE artcl_idntfr=ANY($1::uuid[]) AND prcs_stts_cd='failed' AND NOT COALESCE((${encrypted}),false)`,[by('extraction_failed')]);
      const indexed=settings.embeddings?await client.query(`UPDATE doc_artcl_txt SET idx_stts_cd='pending',idx_fail_rsn=NULL
        WHERE artcl_idntfr=ANY($1::uuid[]) AND prcs_stts_cd='ready' AND idx_stts_cd='failed'`,[by('failed')]):null;
      return (created.rowCount??0)+(retried.rowCount??0)+(indexed?.rowCount??0);
    });
    res.json({queued,skipped:items.length-queued});
  });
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
        AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND t.prcs_stts_cd='failed' AND NOT COALESCE((${encrypted}),false)
        AND ${storageOwnedBy('a.storage_id', '$2')}`,
        [id, space],
      );
      if (updated.rowCount) return res.sendStatus(204);
    } else if (req.body?.stage === 'index') {
      if (!settings.embeddings)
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
