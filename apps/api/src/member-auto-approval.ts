import express from 'express';
import type pg from 'pg';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {HttpError,lockSpace,transaction} from './drive-db.js';

export function inviteRoutes(db:pg.Pool,admin:boolean){
  const router=express.Router();
  router.use((_req,res,next)=>{
    const user=res.locals.user;
    if(user.status!=='active'||(admin&&user.service_role!=='admin')) throw new HttpError(403,'접근 권한이 없습니다.');
    res.set('Cache-Control','no-store');
    next();
  });
  router.get('/',async(_req,res)=>{
    const invites=(await db.query(`SELECT i.id,i.recipient,s.doc_space_nm AS name,i.expires_at
      FROM team_invite i JOIN doc_space s ON s.doc_space_idntfr=i.space_id
      JOIN user_acnt a ON a.acnt_idntfr=i.issuer
      WHERE i.expires_at>now() AND a.role_cd='admin' AND a.acnt_stts_cd='active'
      AND ($1::boolean OR i.recipient=$2) ORDER BY i.expires_at`,[admin,res.locals.user.id])).rows;
    const spaces=admin?(await db.query('SELECT doc_space_idntfr AS id,doc_space_nm AS name FROM doc_space ORDER BY 1')).rows:[];
    res.json({invites,spaces});
  });
  if(admin) router.post('/',async(req,res)=>{
    const input=z.object({recipient:z.string().uuid(),space:z.number().int().positive()}).safeParse(req.body);
    if(!input.success||input.data.recipient===res.locals.user.id) throw new HttpError(400,'초대 대상을 확인하세요.');
    const {recipient,space}=input.data;
    await transaction(db,async c=>{
      await lockSpace(c,space);
      const result=await c.query(`INSERT INTO team_invite(id,recipient,issuer,space_id)
        SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$2 AND acnt_stts_cd='active')
        AND EXISTS(SELECT FROM doc_space WHERE doc_space_idntfr=$4)
        AND NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$2 AND doc_space_idntfr=$4)
        ON CONFLICT(recipient,space_id) DO UPDATE SET id=excluded.id,issuer=excluded.issuer,expires_at=excluded.expires_at`,
        [randomUUID(),recipient,res.locals.user.id,space]);
      if(!result.rowCount) throw new HttpError(409,'이미 참여했거나 초대할 수 없는 계정입니다.');
    });
    res.json({ok:true});
  });
  router.post('/:id',async(req,res)=>{
    const id=z.string().uuid().safeParse(req.params.id);
    if(!id.success||typeof req.body?.accept!=='boolean'||(admin&&req.body.accept)) throw new HttpError(400,'잘못된 요청입니다.');
    const user=res.locals.user.id;
    const missing=()=>new HttpError(404,'유효한 초대가 없습니다.');
    await transaction(db,async c=>{
      const args=[id.data,user,admin];
      const found=await c.query('SELECT space_id,issuer FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3::boolean)',args);
      if(!found.rowCount) throw missing();
      const {space_id,issuer}=found.rows[0];
      await lockSpace(c,space_id);
      if(req.body.accept){
        const active=await c.query(`SELECT acnt_idntfr FROM user_acnt WHERE acnt_stts_cd='active'
          AND (acnt_idntfr=$1 OR (acnt_idntfr=$2 AND role_cd='admin')) ORDER BY 1 FOR UPDATE`,[user,issuer]);
        if(active.rowCount!==2) throw missing();
      }
      const removed=await c.query('DELETE FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3::boolean) AND expires_at>clock_timestamp()',args);
      if(!removed.rowCount) throw missing();
      if(req.body.accept) await c.query(`INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,trash_purge_yn,root_acl_enabled,default_yn)
        SELECT $1,$2,'viewer',false,true,NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn)
        ON CONFLICT DO NOTHING`,[user,space_id]);
    });
    res.json({ok:true});
  });
  return router;
}
