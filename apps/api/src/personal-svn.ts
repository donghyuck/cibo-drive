import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import {folder} from './drive-reads.js';
import {listSvnDirectories} from './svn-directories.js';
import { HttpError, transaction, lockSpace, nameOf } from './drive-db.js';
import { createSvnHistory, svnAddress } from './svn-history.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

const connectionInput = z.object({
  address: z.string().trim().min(1).max(2048),
  username: z.string().trim().max(254).regex(/^[^:\x00-\x1f\x7f]*$/),
  password: z.string().max(512).regex(/^[^\x00-\x1f\x7f]*$/),
}).strict().refine((value) => Boolean(value.username) === Boolean(value.password));

type Connection = { id: string; address: string; username: string; sealed_password: string };
const fields = 'id, address, username';
const context = (owner: string, row: Omit<Connection, 'sealed_password'>) =>
  JSON.stringify(['personal-svn', owner, row.id, row.address, row.username]);

function address(value: string) {
  try { return svnAddress(value); }
  catch { throw new HttpError(400, '계정 정보나 쿼리 문자열이 없는 HTTPS SVN 주소를 입력하세요.'); }
}

export async function personalSvnCredentials({db,serverEnv=process.env}:Pick<Settings,'db'|'serverEnv'>,id:string, account:string) {
    const { rows: [row] } = await db.query<Connection>(
      'SELECT ' + fields + ', sealed_password FROM personal_svn_connection WHERE id=$1 AND account_id=$2',
      [id, account],
    );
    if (!row) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    let password: string;
    try { password = z.string().parse(openSecret(serverEnv, context(account, row), row.sealed_password)); }
    catch { throw new HttpError(503, '저장된 SVN 인증 정보를 열 수 없습니다. 연결을 다시 등록하세요.'); }
    return {row,password};
  }

export function personalSvn({ db, serverEnv = process.env }: Pick<Settings,'db'|'serverEnv'>, readDirectories = listSvnDirectories) {
  const configured = /^[a-f0-9]{64}$/i.test(serverEnv.CIBO_STORAGE_MASTER_KEY ?? '');
  const read = createSvnHistory();
  const router = express.Router();
  const owner = (res: express.Response): string => res.locals.user.id;
  router.use((_req, res, next) => {
    if (res.locals.user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    next();
  });
  function requireConfig() {
    if (!configured) throw new HttpError(503, '서버의 SVN 암호화 키 설정이 필요합니다.');
  }
  function connection(value: unknown) {
    requireConfig();
    const input = connectionInput.safeParse(value);
    if (!input.success) throw new HttpError(400, 'SVN 주소, 계정과 비밀번호를 확인하세요.');
    return input.data;
  }
  function connectionId(value: unknown) {
    const id = z.uuid().safeParse(value);
    if (!id.success) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    return id.data;
  }
  router.get('/', async (_req, res) => {
    const { rows } = await db.query(
      'SELECT ' + fields + ' FROM personal_svn_connection WHERE account_id=$1 ORDER BY address, username',
      [owner(res)],
    );
    res.json({ configured, connections: rows });
  });
  router.post('/test', async (req, res) => {
    const input = connection(req.body);
    const target = address(input.address);
    await read(target, input.username, input.password, true);
    res.sendStatus(204);
  });
  router.post('/', async (req, res) => {
    const input = connection(req.body);
    const target = address(input.address);
    await read(target, input.username, input.password, true);
    const account = owner(res);
    const row = { id: randomUUID(), address: target.href, username: input.username };
    const sealed = sealSecret(serverEnv, context(account, row), input.password);
    const { rows } = await db.query(
      'INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5) ' +
      'ON CONFLICT(account_id,address,username) DO NOTHING RETURNING ' + fields,
      [row.id, account, row.address, row.username, sealed],
    );
    if (!rows.length) throw new HttpError(409, '이미 연결된 SVN 경로와 계정입니다.');
    res.status(201).json(rows[0]);
  });
  const credentials=(id:string,account:string)=>personalSvnCredentials({db,serverEnv},id,account);
  router.get('/:id/directories',async(req,res)=>{
    requireConfig();
    const id=connectionId(req.params.id),account=owner(res);
    const path=req.query.path??'';
    if(typeof path!=='string'||path.length>2048)throw new HttpError(400,'폴더 경로를 확인하세요.');
    const {row,password}=await credentials(id,account);
    const directories=await readDirectories(row.address,path,row.username,password);
    if(!(await db.query('SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2',[id,account])).rowCount)
      throw new HttpError(404,'SVN 연결이 해제되었습니다.');
    res.json({path,directories});
  });
  const policyInput=z.object({connectionId:z.uuid(),path:z.string().max(2048),create:z.boolean(),update:z.boolean(),delete:z.boolean(),push:z.object({create:z.boolean(),update:z.boolean(),delete:z.boolean()}).strict().optional()}).strict();
  function team(res:express.Response):number {
    const user=res.locals.user;
    if(!user.space_id||!['editor','admin'].includes(user.role))throw new HttpError(403,'팀 폴더 편집 권한이 필요합니다.');
    return user.space_id;
  }
  router.get('/folders/:folderId/settings',async(req,res)=>{
    const space=team(res),id=connectionId(req.params.folderId);
    await folder(db,id,space);
    const {rows}=await db.query(`SELECT p.connection_id AS "connectionId",p.directory AS path,c.address,p.allow_create AS create,p.allow_update AS update,p.allow_delete AS delete,
      jsonb_build_object('create',p.push_create,'update',p.push_update,'delete',p.push_delete) AS push
      FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
      WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3`,[id,space,owner(res)]);
    res.json({settings:rows[0]??null});
  });
  async function saveFolderPolicy(req:express.Request,res:express.Response,importChild:boolean){
    requireConfig();
    const destination=connectionId(req.params.folderId),space=team(res),account=owner(res);
    const parsed=policyInput.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,'연결 경로와 동기화 권한을 확인하세요.');
    const input=parsed.data;
    const {row,password}=await credentials(input.connectionId,account);
    await folder(db,destination,space);
    if(input.push&&Object.values(input.push).some(Boolean)&&!(serverEnv.CIBO_SVN_COMMIT_ORIGINS??'').split(',').includes(new URL(row.address).origin))
      throw new HttpError(403,'서버에서 허용한 SVN 주소만 커밋 권한을 설정할 수 있습니다.');
    const before=await db.query('SELECT connection_id,directory FROM svn_folder_policy WHERE folder_id=$1 AND space_id=$2',[destination,space]);
    const checkTarget=(existing:{connection_id:string;directory:string}|undefined)=>{
      if(!existing)return;
      if(importChild)throw new HttpError(409,'연결된 폴더 안에는 외부 저장소를 가져올 수 없습니다.');
      if(existing.connection_id!==input.connectionId || existing.directory!==input.path)
        throw new HttpError(409,'연결된 리포지토리와 폴더는 변경할 수 없습니다.');
    };
    checkTarget(before.rows[0]);
    if(!before.rowCount)await readDirectories(row.address,input.path,row.username,password,true);
    const folderId=await transaction(db,async client=>{
      await lockSpace(client,space);
      const member=await client.query(`SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
        WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND m.team_role_cd IN ('admin','editor') AND a.acnt_stts_cd='active' FOR SHARE OF m,a`,[account,space]);
      if(!member.rowCount)throw new HttpError(403,'팀 폴더 편집 권한이 필요합니다.');
      const target=await folder(client,destination,space,true);
      if(!importChild&&!target.parent_id)throw new HttpError(400,'팀 하위 폴더를 선택하세요.');
      const personal=await client.query('SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2 FOR SHARE',[input.connectionId,account]);
      if(!personal.rowCount)throw new HttpError(404,'SVN 연결이 해제되었습니다.');
      const locked=await client.query('SELECT connection_id,directory FROM svn_folder_policy WHERE folder_id=$1 AND space_id=$2 FOR UPDATE',[destination,space]);
      checkTarget(locked.rows[0]);
      if(before.rowCount&&!locked.rowCount)throw new HttpError(409,'연결이 변경되었습니다. 다시 확인하세요.');
      let id=destination;
      if(importChild){
        const url=new URL(row.address);
        const leaf=input.path?input.path.split('/').pop():decodeURIComponent(url.pathname.split('/').filter(Boolean).pop()??url.hostname);
        const name=nameOf(leaf);
        if((await client.query('SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL LIMIT 1',[destination,name])).rowCount)
          throw new HttpError(409,'현재 위치에 같은 이름의 파일 또는 폴더가 있습니다.');
        const created=await client.query(`INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,storage_id,creatr_acnt_idntfr)
          VALUES($1,$2,$3,$4,$5) RETURNING artcl_idntfr AS id`,[space,destination,name,target.storage_id,account]);
        id=created.rows[0].id;
        await client.query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'folder.create',$2)",[account,id]);
      }
      const existing=await client.query('SELECT connection_id,space_id FROM svn_folder_policy WHERE folder_id=$1 FOR UPDATE',[id]);
      if(existing.rowCount && (existing.rows[0].space_id!==space || !(await client.query('SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2',[existing.rows[0].connection_id,account])).rowCount))
        throw new HttpError(409,'다른 연결이 설정된 폴더입니다.');
      if(!existing.rowCount && (await client.query('SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL LIMIT 1',[id])).rowCount)
        throw new HttpError(409,'최초 연결은 빈 폴더에서 설정하세요.');
      if((await client.query("SELECT 1 FROM svn_commit_review WHERE folder_id=$1 AND status IN ('running','uncertain')",[id])).rowCount)
        throw new HttpError(409,'진행 중인 커밋의 결과를 먼저 확인하세요.');
      await client.query(`INSERT INTO svn_folder_policy(folder_id,space_id,connection_id,directory,allow_create,allow_update,allow_delete,push_create,push_update,push_delete)
        VALUES($1,$2,$3,$4,$5,$6,$7,coalesce($8,false),coalesce($9,false),coalesce($10,false))
        ON CONFLICT(folder_id) DO UPDATE SET allow_create=excluded.allow_create,allow_update=excluded.allow_update,allow_delete=excluded.allow_delete,
        push_create=coalesce($8,svn_folder_policy.push_create),push_update=coalesce($9,svn_folder_policy.push_update),push_delete=coalesce($10,svn_folder_policy.push_delete)`,
        [id,space,input.connectionId,input.path,input.create,input.update,input.delete,input.push?.create,input.push?.update,input.push?.delete]);
      return id;
    });
    res.status(importChild?201:200).json({folderId,settings:{...input,address:row.address}});
  }
  router.put('/folders/:folderId/settings',(req,res)=>saveFolderPolicy(req,res,false));
  router.post('/folders/:folderId/import',(req,res)=>saveFolderPolicy(req,res,true));
  router.post('/:id/history', async (req, res) => {
    requireConfig();
    const id=connectionId(req.params.id),account=owner(res);
    const {row,password}=await credentials(id,account);
    const target=address(row.address);
    const revisions = await read(target, row.username, password);
    const current = await db.query('SELECT 1 FROM personal_svn_connection WHERE id=$1 AND account_id=$2', [id, account]);
    if (!current.rowCount) throw new HttpError(404, 'SVN 연결이 해제됐거나 변경됐습니다.');
    res.json({ revisions });
  });
  router.delete('/:id', async (req, res) => {
    const result = await db.query('DELETE FROM personal_svn_connection WHERE id=$1 AND account_id=$2', [
      connectionId(req.params.id), owner(res),
    ]);
    if (!result.rowCount) throw new HttpError(404, 'SVN 연결을 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  return router;
}
