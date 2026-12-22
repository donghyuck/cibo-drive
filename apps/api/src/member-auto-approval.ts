import express from 'express';
import type pg from 'pg';
import {z} from 'zod';
import {HttpError, lockSpace, transaction} from './drive-db.js';

const grantSchema = z.object({
  storageId:z.number().int().positive(),
  read:z.boolean(),create:z.boolean(),update:z.boolean(),delete:z.boolean(),
}).strict().refine(grant=>grant.read||!(grant.create||grant.update||grant.delete));
const spaceSchema = z.object({
  spaceId:z.number().int().positive(),
  role:z.enum(['viewer','editor','admin']),
  purge:z.boolean(),
  drives:z.array(grantSchema).max(256),
}).strict().refine(space=>new Set(space.drives.map(d=>d.storageId)).size===space.drives.length &&
  (space.role!=='viewer'||!space.drives.some(d=>d.create||d.update||d.delete)));
const spacesSchema = z.array(spaceSchema).max(50)
  .refine(spaces=>new Set(spaces.map(s=>s.spaceId)).size===spaces.length);
const inputSchema = z.object({enabled:z.boolean(),revision:z.number().int().nonnegative(),spaces:spacesSchema}).strict();
type SpacePolicy = z.infer<typeof spaceSchema>;
type Space = {spaceId:number;name:string;drives:{storageId:number;name:string;provider:string|null}[]};
type Policy = {enabled:boolean;revision:number;spaces:SpacePolicy[]};

async function catalog(db:pg.Pool|pg.PoolClient):Promise<Space[]> {
  return (await db.query<Space>(`SELECT sp.doc_space_idntfr AS "spaceId",sp.doc_space_nm AS name,
    coalesce((SELECT jsonb_agg(jsonb_build_object('storageId',s.storage_id,'name',s.display_name,'provider',s.provider) ORDER BY s.storage_id)
      FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
      AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
      WHERE s.owner_space_idntfr=sp.doc_space_idntfr),'[]'::jsonb) AS drives
    FROM doc_space sp ORDER BY sp.doc_space_idntfr`)).rows;
}

async function policy(db:pg.Pool|pg.PoolClient,lock=false):Promise<Policy> {
  const {rows:[row]}=await db.query<Policy>('SELECT enabled,revision,spaces FROM member_auto_approval WHERE singleton'+(lock?' FOR SHARE':''));
  return row;
}

export function memberAutoApprovalRoutes(db:pg.Pool) {
  const r=express.Router();
  r.get('/',async(_req,res)=>res.json({...await policy(db),catalog:await catalog(db)}));
  r.post('/',async(req,res)=>{
    const parsed=inputSchema.safeParse(req.body);
    if(!parsed.success) throw new HttpError(400,'자동 승인 권한을 확인하세요.');
    const input=parsed.data;
    const result=await transaction(db,async client=>{
      const current=await client.query('SELECT revision FROM member_auto_approval WHERE singleton FOR UPDATE');
      if(current.rows[0].revision!==input.revision) throw new HttpError(409,'자동 승인 설정이 변경됐습니다. 새로고침하세요.');
      for(const id of input.spaces.map(s=>s.spaceId).sort((a,b)=>a-b)) await lockSpace(client,id);
      const available=await catalog(client);
      for(const selected of input.spaces){
        const space=available.find(s=>s.spaceId===selected.spaceId);
        if(!space||selected.drives.some(d=>!space.drives.some(root=>root.storageId===d.storageId)))
          throw new HttpError(400,'등록된 팀 공간과 드라이브만 지정할 수 있습니다.');
      }
      if(input.enabled&&!input.spaces.length) throw new HttpError(400,'자동 승인할 팀 공간을 선택하세요.');
      const {rows:[saved]}=await client.query<Policy>(
        'UPDATE member_auto_approval SET enabled=$1,spaces=$2::jsonb,revision=revision+1 WHERE singleton RETURNING enabled,revision,spaces',
        [input.enabled,JSON.stringify(input.spaces)],
      );
      const admin=res.locals.user.id;
      await client.query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'member.auto_approval.update',$1)",[admin]);
      return {...saved,catalog:available};
    });
    res.json(result);
  });
  return r;
}

// Called only after the first successful insert of a new Google account.
// Existing, suspended and manually pending accounts are never re-approved by this policy.
export async function applyMemberAutoApproval(client:pg.PoolClient,accountId:string) {
  const current=await policy(client,true);
  if(!current.enabled) return;
  const parsed=spacesSchema.safeParse(current.spaces);
  if(!parsed.success) return;
  const selected=[...parsed.data].sort((a,b)=>a.spaceId-b.spaceId);
  for(const space of selected) await lockSpace(client,space.spaceId);
  const available=await catalog(client);
  const memberships=selected.filter(space=>available.some(s=>s.spaceId===space.spaceId));
  if(!memberships.length) return;
  for(const [index,space] of memberships.entries()){
    const valid=available.find(s=>s.spaceId===space.spaceId)!;
    await client.query(`INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn,trash_purge_yn,root_acl_enabled)
      VALUES($1,$2,$3,$4,$5,true)`,[accountId,space.spaceId,space.role,index===0,space.purge]);
    for(const grant of space.drives.filter(d=>d.read&&valid.drives.some(r=>r.storageId===d.storageId))){
      await client.query(`INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete)
        VALUES($1,$2,$3,true,$4,$5,$6)`,[accountId,space.spaceId,grant.storageId,grant.create,grant.update,grant.delete]);
    }
  }
  // New members can receive team roles, while service administration remains a separate grant.
  await client.query("UPDATE user_acnt SET acnt_stts_cd='active' WHERE acnt_idntfr=$1 AND acnt_stts_cd='pending'",[accountId]);
  await client.query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'member.auto_approved',$1)",[accountId]);
}
