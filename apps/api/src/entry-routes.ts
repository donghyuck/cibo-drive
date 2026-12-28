import { requireRootPermission } from './root-access.js';
import {folderImpact,confirmFolderAction} from './svn-folder-lifecycle.js';
import {addFolderSvnSummaries} from './folder-svn-summary.js';
import express from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { extname } from 'node:path';
import { HttpError, lockSpace, nameOf, transaction } from './drive-db.js';

import { tree, searchFiles, keywordCounts } from './drive-reads.js';
import { parseDocumentFilters } from './document-catalog.js';
import { topicRelations } from './topic-relations.js';
import { storageOwnedBy } from './object-storage.js';
const fields =
  'artcl_idntfr AS id, artcl_nm AS name, s3_objt_key IS NULL AS folder';
function checkedName(input: unknown, existing: string, isFile: boolean) {
  const name = nameOf(input);
  if (isFile && extname(existing).toLowerCase() !== extname(name).toLowerCase())
    throw new HttpError(400, '파일 확장자는 유지하세요.');
  return name;
}

function searchFolder(value: unknown) {
  if (value === undefined) return undefined;
  const id = z.uuid().safeParse(value);
  if (!id.success) throw new HttpError(400, '검색할 폴더를 확인하세요.');
  return id.data;
}

export function entryRoutes(db: pg.Pool, current?:string|(()=>string|undefined)) {
  const r = express.Router();
  const model=()=>typeof current==='function'?current():current;
  r.get('/search', async (req, res) => {
    const q = req.query.q ?? '';
    const {keyword} = parseDocumentFilters({keyword:req.query.keyword});
    if (typeof q !== 'string' || q.length > 200 || (!q.trim() && !keyword))
      throw new HttpError(400, '검색어를 확인하세요.');
    const folderId = searchFolder(req.query.folderId);
    const {keyword:related} = parseDocumentFilters({keyword:req.query.related});
    const cards = req.query.cards==='1' ? {model:model(),includeFolders:req.query.folders==='1',topicsOnly:req.query.topics==='1'} : undefined;
    if (related && (!keyword || !cards?.topicsOnly)) throw new HttpError(400,'연관 키워드 검색 조건을 확인하세요.');
    const rows = await searchFiles(db,res.locals.user.space_id,q.trim(),null,0,folderId,cards,keyword,related);
    await addFolderSvnSummaries(db,res.locals.user.space_id,res.locals.user.id,rows.filter(item=>item.folder));
    res.set('Cache-Control','private, no-store');
    res.json(rows);
  });
  r.get('/keywords', async (req, res) => {
    const folderId = searchFolder(req.query.folderId);
    const counts = await keywordCounts(db,res.locals.user.space_id,folderId,req.query.topics==='1');
    res.set('Cache-Control','private, no-store').json(counts);
  });
  r.get('/keywords/relations', async (req,res) => {
    const {keyword} = parseDocumentFilters({keyword:req.query.keyword});
    if (!keyword) throw new HttpError(400,'핵심 키워드를 확인하세요.');
    const folderId = searchFolder(req.query.folderId);
    const relations = await topicRelations(db,res.locals.user.space_id,keyword,folderId,model());
    res.set('Cache-Control','private, no-store').json(relations);
  });
  r.get('/destinations/:id', async (req, res) => {
    const { rows } = await db.query(
      tree +
        `, counts AS (SELECT parent,count(*)::int AS files FROM tree
        CROSS JOIN LATERAL unnest(ids[1:cardinality(ids)-1]) AS ancestors(parent)
        WHERE s3_objt_key IS NOT NULL GROUP BY parent)
      SELECT artcl_idntfr AS id,path,coalesce(files,0) AS file_count FROM tree LEFT JOIN counts ON parent=artcl_idntfr
      WHERE s3_objt_key IS NULL AND NOT ($2::uuid=ANY(ids))
        AND storage_id=(SELECT storage_id FROM tree WHERE artcl_idntfr=$2) ORDER BY path`,
      [res.locals.user.space_id, req.params.id],
    );
    res.json(rows);
  });
  r.get('/trash', async (_req, res) => {
    if (res.locals.user.role === 'viewer' && !res.locals.user.purge)
      throw new HttpError(403, '휴지통 관리 권한이 필요합니다.');
    const { rows } = await db.query(
      `SELECT ${fields}, del_dt AS trashed_at,
        drive_root_allowed($2,$1,storage_id,'update') AS "canRestore",
        drive_root_allowed($2,$1,storage_id,'purge') AS "canPurge"
      FROM doc_artcl
      WHERE doc_space_idntfr=$1 AND del_grp_idntfr=artcl_idntfr
        AND ${storageOwnedBy('doc_artcl.storage_id', '$1')} ORDER BY del_dt DESC,artcl_idntfr`,
      [res.locals.user.space_id,res.locals.user.id],
    );
    await addFolderSvnSummaries(db,res.locals.user.space_id,res.locals.user.id,rows.filter(item=>item.folder));
    res.json(rows);
  });
  r.get('/entries/:id/impact',async(req,res)=>{
    const {linkedIds,...plan}=await folderImpact(db,res.locals.user,req.params.id);
    res.set('Cache-Control','private, no-store').json(plan);
  });
  r.post('/entries/:id/:action', async (req, res) => {
    const { id, action } = req.params;
    if (!['rename', 'move', 'trash', 'restore','disconnect'].includes(action))
      throw new HttpError(404, '지원하지 않는 작업입니다.');
    const u = res.locals.user;
    await transaction(db, async (client) => {
      await lockSpace(client, u.space_id);
      await changeEntry(client, u, id, action, req.body ?? {});
    });
    res.sendStatus(204);
  });
  return r;
}

export async function changeEntry(
  client: pg.PoolClient,
  u: { id: string; space_id: number },
  id: string,
  action: string,
  input: {
    name?: unknown;
    parent?: unknown;
    expectedParent?: unknown;
    expectedName?: unknown;
    impactToken?: unknown;
  },
) {
  const {
    rows: [item],
  } = await client.query(
    `SELECT artcl_nm AS name,up_artcl_idntfr AS parent,s3_objt_key IS NOT NULL AS file,
        storage_id,del_grp_idntfr AS batch FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
          AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}`,
    [id, u.space_id],
  );
  if (!item || (action === 'restore' ? item.batch !== id : item.batch !== null))
    throw new HttpError(404, '항목을 찾을 수 없습니다.');
  await requireRootPermission(client,u,item.storage_id,action==='trash'?'delete':'update');
  if (!item.parent)
    throw new HttpError(400, '문서 공간의 루트는 변경할 수 없습니다.');
  if (
    input.expectedParent !== undefined &&
    input.expectedParent !== item.parent
  )
    throw new HttpError(409, '항목의 위치가 바뀌었습니다.');
  if (action === 'rename') {
    if (input.expectedName !== undefined && item.name !== input.expectedName)
      throw new HttpError(409, '이름이 바뀌었습니다. 항목을 다시 확인하세요.');
    const name = checkedName(input.name, item.name, item.file);
    await client.query(
      'UPDATE doc_artcl SET artcl_nm=$2 WHERE artcl_idntfr=$1',
      [id, name],
    );
  } else if (action === 'move') {
    const parent = input.parent;
    if (typeof parent !== 'string')
      throw new HttpError(400, '대상 폴더를 선택하세요.');
    const {
      rows: [dest],
    } = await client.query(
      tree +
        ' SELECT storage_id,$3::uuid=ANY(ids) AS cycle FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NULL',
      [u.space_id, parent, id],
    );
    if (!dest) throw new HttpError(404, '대상 폴더를 찾을 수 없습니다.');
    await requireRootPermission(client,u,dest.storage_id,'create');
    if (dest.storage_id !== item.storage_id)
      throw new HttpError(409, '저장소 간 이동은 지원하지 않습니다.');
    if (dest.cycle)
      throw new HttpError(400, '자기 자신이나 하위 폴더로 이동할 수 없습니다.');
    await client.query(
      'UPDATE doc_artcl SET up_artcl_idntfr=$2 WHERE artcl_idntfr=$1',
      [id, parent],
    );
  } else if (action === 'disconnect') {
    await confirmFolderAction(client,u,id,'disconnect',input.impactToken);
  } else if (action === 'trash') {
    if(!item.file) await confirmFolderAction(client,u,id,'trash',input.impactToken);
    // Previously trashed children belong to a different restore operation.
    await client.query(
      `WITH RECURSIVE subtree(id) AS (
          SELECT $1::uuid UNION ALL SELECT a.artcl_idntfr FROM doc_artcl a JOIN subtree t ON a.up_artcl_idntfr=t.id
          WHERE a.del_grp_idntfr IS NULL AND a.doc_space_idntfr=$2
            AND ${storageOwnedBy('a.storage_id', '$2')})
          UPDATE doc_artcl SET del_grp_idntfr=$1,del_dt=now() WHERE artcl_idntfr IN (SELECT id FROM subtree)`,
      [id, u.space_id],
    );
  } else {
    const parent = await client.query(
      `SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2
       AND del_grp_idntfr IS NULL AND ${storageOwnedBy('doc_artcl.storage_id', '$2')}`,
      [item.parent, u.space_id],
    );
    if (!parent.rowCount)
      throw new HttpError(409, '상위 폴더를 먼저 복원하세요.');
    const name = checkedName(input.name ?? item.name, item.name, item.file);
    await client.query(
      `UPDATE doc_artcl SET artcl_nm=CASE WHEN artcl_idntfr=$1 THEN $2 ELSE artcl_nm END,
          del_grp_idntfr=NULL,del_dt=NULL WHERE del_grp_idntfr=$1 AND doc_space_idntfr=$3
          AND ${storageOwnedBy('doc_artcl.storage_id', '$3')}`,
      [id, name, u.space_id],
    );
  }
  await client.query(
    'INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)',
    [u.id, 'entry.' + action, id],
  );
}
