import express from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { aiTree, tree, noteMatch } from './drive-reads.js';
import { HttpError } from './drive-db.js';
import { cachedGoogleProfileImage } from './google-profile-image.js';

const noteFields = `d.id,d.file_id AS "fileId",f.artcl_nm AS "fileName",f.path[1:cardinality(f.path)-1] AS path,
  d.author_id AS "authorId",u.user_eml_addr AS author,d.title,d.body,d.source_url AS "sourceUrl",
  d.created_at AS "createdAt",d.updated_at AS "updatedAt"`;
const webNoteFields = `${noteFields},CASE WHEN u.prfl_img_url IS NOT NULL
  THEN '/api/notes/' || d.id || '/author-avatar' END AS "authorPicture"`;
const noteRows = `FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr
  LEFT JOIN user_acnt u ON u.acnt_idntfr=d.author_id WHERE f.s3_objt_key IS NOT NULL`;
const inputSchema = z.object({
  title:z.string().trim().min(1).max(160),body:z.string().trim().min(1).max(12000),
  sourceUrl:z.url({protocol:/^https?$/}).max(2048).or(z.literal('')).optional(),
}).strict();
const editSchema = inputSchema.extend({expectedUpdatedAt:z.iso.datetime()});

export async function searchNotes(db:pg.Pool, space:number, question:string, limit:number, fileId?:string, folderId?:string) {
  const {rows}=await db.query(aiTree+` SELECT ${noteFields} ${noteRows}
    AND ($3::uuid IS NULL OR d.file_id=$3) AND ($4::uuid IS NULL OR $4=ANY(f.ids))
    AND ${noteMatch('d','$2')} ORDER BY d.updated_at DESC,d.id LIMIT $5`,[space,question,fileId??null,folderId??null,limit]);
  return rows;
}

export function documentNotes(db:pg.Pool) {
  const router=express.Router();
  router.get('/files/:fileId/notes',async (req,res)=>{
    const {space_id}=res.locals.user;
    const {rows}=await db.query(tree+` SELECT ${webNoteFields} ${noteRows} AND d.file_id=$2 ORDER BY d.updated_at DESC,d.id`,[space_id,req.params.fileId]);
    res.json(rows);
  });
  router.get('/notes/:id',async (req,res)=>{
    const {rows:[row]}=await db.query(tree+` SELECT ${webNoteFields} ${noteRows} AND d.id=$2`,[res.locals.user.space_id,req.params.id]);
    if(!row)throw new HttpError(404,'노트를 찾을 수 없습니다.');
    res.json(row);
  });
  router.get('/notes/:id/author-avatar',async (req,res)=>{
    const id=z.uuid().safeParse(req.params.id);
    if(!id.success)throw new HttpError(404,'작성자 사진이 없습니다.');
    const {rows:[row]}=await db.query(tree+` SELECT u.prfl_img_url AS picture ${noteRows} AND d.id=$2`,
      [res.locals.user.space_id,id.data]);
    const image=row && await cachedGoogleProfileImage(row.picture);
    if(!image)throw new HttpError(404,'작성자 사진이 없습니다.');
    res.set('X-Content-Type-Options','nosniff').type(image.contentType).send(image.bytes);
  });
  router.post('/files/:fileId/notes',async (req,res)=>{
    const parsed=inputSchema.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,'노트 제목, 본문과 출처 링크를 확인하세요.');
    const {id,space_id}=res.locals.user;
    const {title,body,sourceUrl}=parsed.data;
    const result=await db.query(tree+`
      INSERT INTO document_note(file_id,author_id,title,body,source_url)
      SELECT f.artcl_idntfr,$3,$4,$5,$6 FROM tree f
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=f.doc_space_idntfr AND m.acnt_idntfr=$3
      JOIN user_acnt u ON u.acnt_idntfr=m.acnt_idntfr
      WHERE f.artcl_idntfr=$2 AND f.s3_objt_key IS NOT NULL AND m.team_role_cd IN ('admin','editor')
        AND u.acnt_stts_cd='active' RETURNING id`,[space_id,req.params.fileId,id,title,body,sourceUrl||null]);
    if(!result.rowCount)throw new HttpError(404,'노트를 추가할 문서를 찾을 수 없습니다.');
    res.status(201).json(result.rows[0]);
  });
  router.patch('/notes/:id',async (req,res)=>{
    const parsed=editSchema.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,'노트 내용과 수정 시각을 확인하세요.');
    const {id,space_id}=res.locals.user;
    const {title,body,sourceUrl,expectedUpdatedAt}=parsed.data;
    const result=await db.query(tree+`
      UPDATE document_note d SET title=$4,body=$5,source_url=$6,updated_at=clock_timestamp()
      FROM tree f,doc_space_acs_authrt m,user_acnt u WHERE d.file_id=f.artcl_idntfr AND d.id=$2
        AND m.doc_space_idntfr=f.doc_space_idntfr AND m.acnt_idntfr=$3 AND u.acnt_idntfr=$3
        AND u.acnt_stts_cd='active' AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$3))
        AND date_trunc('milliseconds',d.updated_at)=$7::timestamptz RETURNING d.id`,
      [space_id,req.params.id,id,title,body,sourceUrl||null,expectedUpdatedAt]);
    if(!result.rowCount)throw new HttpError(409,'노트가 변경됐거나 수정 권한이 없습니다. 목록을 새로고침하세요.');
    res.sendStatus(204);
  });
  router.delete('/notes/:id',async (req,res)=>{
    const {id,space_id}=res.locals.user;
    const result=await db.query(tree+`
      DELETE FROM document_note d USING tree f,doc_space_acs_authrt m,user_acnt u WHERE d.file_id=f.artcl_idntfr AND d.id=$2
        AND m.doc_space_idntfr=f.doc_space_idntfr AND m.acnt_idntfr=$3 AND u.acnt_idntfr=$3
        AND u.acnt_stts_cd='active' AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$3))
      RETURNING d.id`,[space_id,req.params.id,id]);
    if(!result.rowCount)throw new HttpError(404,'삭제할 노트를 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  return router;
}
