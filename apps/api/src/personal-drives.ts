import {createSvnHistory} from './svn-history.js';
import {personalSvnCredentials} from './personal-svn.js';
import {directoryUrl} from './svn-directories.js';
import {readWbsRows} from './document-text.js';
import {receiveFile} from './dot-files.js';
import {mybox} from './mybox.js';
import {authError,authStatus,credentialIdentity,type PersonalAuth} from './personal-auth.js';
import {attachLabelIds} from './drive-labels.js';
import {commitRequests} from './google-commit-request.js';
import {googleCommits} from './google-commit.js';
import {googleSyncTasks} from './google-sync-task.js';
import {prepareRootTransfer} from './google-root-transfer.js';
import {googleSyncStore} from './google-sync-store.js';
import {googleSvnReview} from './google-svn-review.js';
import {googleSvn} from './google-svn.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express, { type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { searchFiles } from './drive-reads.js';
import { oneDrive, oneDrivePreviewLimit, oneDrivePreviewType, oneDriveToken, outsideOneDriveFolder, providerId, safeOneDriveUrl, type OneDriveItem } from './onedrive.js';
import {googleDrive,googleId,googleToken,appScope,writeScope} from './google-drive.js';
import { foldedName, recentPersonalUploadMatches, rememberPersonalUpload, rememberVerifiedUploadParents } from './personal-upload-search.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

import * as copy from './drive-copy.js';
const callbackPath = '/api/personal-drives/callback';
const stateCookie = 'cibo_personal_drive_state';
const uploadLimit = 16 * 1024 ** 2;
const connectionLimit = 8;
const folderLimit = 8;
const nonce = () => randomBytes(32).toString('base64url');
const sha256 = (value: string|Buffer) => createHash('sha256').update(value).digest('hex');
const stateValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const connectionId = z.uuid();

type Actor = { id: string; space_id: number | null; status: string };
type DriveRoot = { id: string; name: string };
type PersonalMatch = { id: string; name: string; location: string[]; source: string; href: string };
type Connection = PersonalAuth & {
  id: string; account_id: string; provider: 'onedrive'|'google'; sealed_token: string;
  root_id: string | null; root_name: string | null; additional_roots: DriveRoot[];
};
const connectionFields = 'p.id,p.account_id,p.provider,p.sealed_token,p.root_id,p.root_name,p.additional_roots,p.provider_identity_hash,p.credential_expires_at,p.credential_revision,p.auth_checked_at,p.reauth_required';
const selectedFolders = (entry: Connection): DriveRoot[] => entry.root_id === null
  ? [] : [{ id: entry.root_id, name: entry.root_name! }, ...entry.additional_roots];
const publicConnection = (entry: Connection) => ({
  id: entry.id, provider: entry.provider, rootName: entry.root_name, configured: entry.root_id !== null,
  roots: selectedFolders(entry), auth:authStatus(entry),
});
const tokenContext = (entry: Pick<Connection, 'id' | 'account_id'|'provider'>) =>
  JSON.stringify(['personal-drive', entry.provider, entry.account_id, entry.id]);
const publicItem = ({ id, name, folder, size, mimeType, createdAt, modifiedAt }: OneDriveItem) => ({
  id, name, folder, size, mimeType, createdAt, modifiedAt,
  preview: size !== null && size <= oneDrivePreviewLimit ? oneDrivePreviewType(mimeType) : null,
});
const trashVersion = (entry: OneDriveItem) => entry.folder
  ? entry.contentVersion ?? (entry.childCount === 0 ? entry.version : null)
  : entry.version;
const usable = (entry: OneDriveItem) => !entry.remote && (entry.folder || entry.file);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, message);
  return result.data;
}

function limitProviderReads(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  const run = async <T>(read: () => Promise<T>) => {
    if (active >= max) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    try { return await read(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  return { run, available: () => active < max - 1 };
}

const binaryLimit=8*1024**2;
const formats=new Map([
  ['xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['pptx','application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['hwpx','application/hwp+zip'],['zip','application/zip'],['pdf','application/pdf'],
  ['png','image/png'],['jpg','image/jpeg'],['jpeg','image/jpeg'],['gif','image/gif'],['webp','image/webp'],
]);
export type AppFileRequest={
  drive?:string;root?:string;file?:string;name?:string;text?:string;
  attachment?:Parameters<typeof receiveFile>[0];expectedSha256?:string;
};
const duplicateFile=()=>new HttpError(409,'같은 이름의 파일이 있습니다. 덮어쓰지 않았습니다.');
const uncertain=()=>new HttpError(409,'저장 결과를 확인할 수 없습니다. 재시도하지 말고 목록에서 먼저 확인하세요.');
function digestResult(id:string,name:string,data:Buffer,expected?:string){
  const digest=sha256(data);
  return {id,name,size:data.length,sha256:digest,verified:expected?digest===expected.toLowerCase():undefined};
}
async function receiveAttachment(settings:Settings,input:AppFileRequest){
  const name=nameOf(input.name);
  const ext=name.slice(name.lastIndexOf('.')+1).toLowerCase();
  const type=formats.get(ext);
  if(!type||!name.includes('.')||!input.attachment)throw new HttpError(400,'지원하는 첨부 파일을 선택하세요.');
  const data=await receiveFile(input.attachment,settings.personalDriveFetch);
  const magic=data.subarray(0,12).toString('hex');
  const signature:Record<string,string>={pdf:'255044462d',png:'89504e470d0a1a0a',jpg:'ffd8ff',jpeg:'ffd8ff',gif:'47494638',webp:'52494646'};
  const member:Record<string,string>={xlsx:'xl/workbook.xml',docx:'word/document.xml',pptx:'ppt/presentation.xml',hwpx:'Contents/content.hpf'};
  if(!magic.startsWith(signature[ext]??'504b0304')||(ext==='webp'&&!magic.endsWith('57454250'))||
      (member[ext]&&!data.includes(member[ext])))throw new HttpError(400,'파일 확장자와 원본 형식을 확인하세요.');
  if(input.expectedSha256&&sha256(data)!==input.expectedSha256.toLowerCase())throw new HttpError(400,'원본 SHA-256 불일치로 저장하지 않았습니다.');
  return {name,type,data};
}
async function boundedOriginal(response:globalThis.Response,size:number){
  if(!response.body||!Number.isSafeInteger(size)||size<1||size>binaryLimit)throw uncertain();
  const parts:Uint8Array[]=[];
  let length=0;
  const reader=response.body.getReader();
  try{
    for(;;){
      const part=await reader.read();
      if(part.done)break;
      length+=part.value.length;
      if(length>size)throw uncertain();
      parts.push(part.value);
    }
  }finally{await reader.cancel().catch(()=>{});}
  if(length!==size)throw uncertain();
  return Buffer.concat(parts,length);
}
export const appFiles=new WeakMap<Settings,(owner:string,hash:string,input:AppFileRequest)=>Promise<Record<string,unknown>>>();
const folderType='application/vnd.google-apps.folder';
async function appCall(settings:Settings,access:string,path:string,body?:BodyInit){
  const response=await (settings.personalDriveFetch??fetch)('https://www.googleapis.com/'+path,{
    headers:{Authorization:'Bearer '+access,...(typeof body==='string'?{'Content-Type':'application/json'}:{})},
    method:body?'POST':'GET',body,redirect:'error',signal:AbortSignal.timeout(15000)
  });
  if(!response.ok)throw new HttpError(409,'Google Drive 요청을 확인하세요. 저장 요청은 재시도 전에 목록을 확인하세요.');
  return response;
}
export function personalDriveRoutes(settings: Settings, sessionDigest: (req: Request) => string) {
  const { db, origin } = settings;
  const svn=googleSvn(settings);
  const tasks=googleSyncTasks();
  function taskScope(req:Request,entry:Pick<Connection,"id"|"account_id">,root:string,binding:string){
    return {binding,drive:entry.id,account:entry.account_id,root,session:sessionDigest(req)};
  }
  async function checkBinding(entry:Pick<Connection,"id"|"account_id">,root:string,binding:string){
    if(!z.uuid().safeParse(binding).success||!(await db.query(
      'SELECT 1 FROM google_svn_binding WHERE id=$1 AND drive_id=$2 AND root_id=$3',
      [binding,entry.id,root])).rowCount)throw new HttpError(404,'SVN 연결을 확인하세요.');
  }
  const env = settings.serverEnv ?? process.env;
  const configured = env.CIBO_STORAGE_BINDING_MODE !== 'recovery' &&
    Boolean(env.CIBO_ONEDRIVE_CLIENT_ID && env.CIBO_ONEDRIVE_CLIENT_SECRET) &&
    /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  const googleConfigured = env.CIBO_STORAGE_BINDING_MODE !== 'recovery' &&
    Boolean(env.CIBO_GOOGLE_DRIVE_CLIENT_ID && env.CIBO_GOOGLE_DRIVE_CLIENT_SECRET) &&
    /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  const google=googleDrive(env.CIBO_GOOGLE_DRIVE_CLIENT_ID??'',env.CIBO_GOOGLE_DRIVE_CLIENT_SECRET??'',origin+callbackPath+'/google',settings.personalDriveFetch);
  const graph = oneDrive({
    clientId: env.CIBO_ONEDRIVE_CLIENT_ID ?? '',
    clientSecret: env.CIBO_ONEDRIVE_CLIENT_SECRET ?? '',
    redirectUri: origin + callbackPath,
  }, settings.personalDriveFetch);
  const router = express.Router();
  const callback = express.Router();
  const recentSearchHints = new Map<string, { parents: string[]; candidates: string[]; until: number }>();
  const cookieOptions = {
    path: callbackPath, secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'lax' as const,
  };
  const actor = (res: Response) => res.locals.personalActor as Actor;
  function requireProvider(provider: Connection['provider']='onedrive') {
    if(provider==='google'){
      if(!googleConfigured)throw new HttpError(503,'Google Drive 연결을 사용할 수 없습니다.');
      return;
    }
    if (!configured) throw new HttpError(503, 'OneDrive 연결을 사용할 수 없습니다.');
  }
  const findId = (req: Request) => parse(connectionId, req.params.id, '저장소 연결을 확인하세요.');
  const itemId = (value: unknown) => parse(providerId, value, 'OneDrive 항목을 확인하세요.');
  async function connection(account: Pick<Actor,'id'>, id: string, tx?: PoolClient,provider:Connection['provider']='onedrive') {
    const { rows: [entry] } = await (tx ?? db).query<Connection>(
      `SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd=$3` +
        (tx ? ' FOR UPDATE OF p FOR SHARE OF a' : ''),
      [id, account.id, 'active'],
    );
    if (!entry||entry.provider!==provider) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
    return entry;
  }
  function selectedRoot(entry: Connection, value: unknown) {
    const roots = selectedFolders(entry);
    if (!roots.length) throw new HttpError(409, '먼저 개인 드라이브 폴더를 선택하세요.');
    if (value === undefined) return roots[0];
    const id = entry.provider==='google'?googleId(value):itemId(value);
    const root = roots.find(folder => folder.id === id);
    if (!root) throw new HttpError(404, '연결된 개인 폴더를 찾을 수 없습니다.');
    return root;
  }
  async function lockConnectedFolders(accountId: string, tx: PoolClient) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 857129))', [accountId]);
  }
  async function changeFolders(user: Actor, id: string, provider:Connection['provider'],
    update: (roots: DriveRoot[]) => DriveRoot[], oldRoot?:string, confirmation?:unknown) {
    let transfer:Awaited<ReturnType<typeof prepareRootTransfer>>|undefined;
    if(provider==='google'&&oldRoot){
      const original=await connection(user,id,undefined,'google');
      const before=selectedFolders(original);
      transfer=await prepareRootTransfer(db,id,user.id,oldRoot,before,update(before),async()=>
        google.browser((await validDriveToken(original)).access,AbortSignal.timeout(30000)));
    }
    return transaction(db, async (tx) => {
      await lockConnectedFolders(user.id, tx);
      const entry = await connection(user, id, tx,provider);
      const current=selectedFolders(entry);
      const [first, ...rest] = update(current);
      const impact=await transfer?.(tx,current,confirmation);
      if(impact&&'svnImpact' in impact)return impact;
      const { rows: [updated] } = await tx.query<Connection>(
        `UPDATE personal_drive_connection p SET root_id=$2,root_name=$3,additional_roots=$4
          WHERE p.id=$1 RETURNING ${connectionFields}`,
        [entry.id, first?.id ?? null, first?.name ?? null, JSON.stringify(rest)],
      );
      return {...publicConnection(updated),...impact};
    });
  }
  const accessToken = (entry: Connection) =>
    (entry.provider==='google'?googleToken:oneDriveToken).parse(JSON.parse(z.string().parse(openSecret(env, tokenContext(entry), entry.sealed_token))));
  const expiresSoon = (expiresAt: number) => Date.now() + 60000 >= expiresAt;
  function hasWriteScope(token: ReturnType<typeof accessToken>) {
    // Older tokens were issued by the same Files.ReadWrite request without retaining the granted scope.
    return token.scope === undefined || token.scope.split(/\s+/).some(value =>
      /^(?:https:\/\/graph\.microsoft\.com\/)?Files\.ReadWrite(?:\.All)?$/i.test(value));
  }
  async function providerIdentity(provider:Connection['provider'],access:string) {
    const identity=provider==='google'?await google.identity(access):await graph.personalDriveId(access,AbortSignal.timeout(15000));
    if(!identity)throw new HttpError(403,'기존 개인 드라이브 계정을 확인할 수 없습니다.');
    return credentialIdentity(identity);
  }
  async function validDriveToken(entry: Connection) {
    requireProvider(entry.provider);
    const token = accessToken(entry);
    if (!expiresSoon(token.expiresAt)) return token;
    try {
      return await transaction(db, async (tx) => {
        const {rows:[locked]}=await tx.query<Connection>(`SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd='active' FOR UPDATE OF p`,[entry.id,entry.account_id]);
        if(!locked||locked.provider!==entry.provider)throw new HttpError(404,'개인 드라이브 연결을 찾을 수 없습니다.');
        const current=accessToken(locked);
        if (!expiresSoon(current.expiresAt)) return current;
        const fresh=entry.provider==='google'?await google.refresh(current.refresh,current.scope):await graph.refresh(current.refresh,hasWriteScope(current));
        if(current.scope===appScope)Object.assign(fresh,{appRoot:googleToken.parse(current).appRoot});
        if(entry.provider==='onedrive'&&hasWriteScope(current)!==hasWriteScope(fresh))throw new HttpError(403,'기존 OneDrive 권한을 확인하세요.');
        const expiry='refreshExpiresAt' in fresh&&typeof fresh.refreshExpiresAt==='number'?new Date(fresh.refreshExpiresAt):null;
        await tx.query('UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=coalesce($3,credential_expires_at),reauth_required=false WHERE id=$1',[locked.id,sealSecret(env,tokenContext(locked),JSON.stringify(fresh)),expiry]);
        return fresh;
      });
    } catch (error) {
      if(authError(error))await db.query('UPDATE personal_drive_connection SET reauth_required=true,auth_checked_at=now() WHERE id=$1 AND account_id=$2 AND credential_revision=$3',[entry.id,entry.account_id,entry.credential_revision]);
      throw error;
    }
  }
  async function verifyRenewalFolders(entry:Connection,access:string) {
    const roots=selectedFolders(entry);
    if(entry.provider==='google'){
      const browser=google.browser(access,AbortSignal.timeout(45000));
      for(const root of roots)await browser.choose(root.id);
    }else{
      const signal=AbortSignal.timeout(45000),anchor=(await graph.get(access,null,signal)).id;
      const verify=scope(access,signal);
      for(const root of roots)if(!(await verify(anchor,root.id)).folder)throw new HttpError(403,'기존 연결 폴더를 확인할 수 없습니다.');
    }
  }
  async function validToken(entry: Connection, requireWrite = false) {
    const token = await validDriveToken(entry);
    if (requireWrite && !hasWriteScope(token)) throw new HttpError(403, 'OneDrive 쓰기 권한을 확인할 수 없습니다.');
    return token.access;
  }

  // Validate the live ancestry, including when a file was moved after search.
  function scope(token: string, signal: AbortSignal, read = (id: string) => graph.get(token, id, signal), usePathExclusion = false) {
    const reads = new Map<string, Promise<OneDriveItem>>();
    const speculative = new Map<string, Promise<OneDriveItem>>();
    const get = (id: string) => {
      const previous = reads.get(id);
      if (previous) return previous;
      const early = speculative.get(id);
      speculative.delete(id);
      const pending = early ? early.catch(error => {
        if (signal.aborted || (error instanceof HttpError && error.status !== 502)) throw error;
        return read(id);
      }) : read(id);
      reads.set(id, pending);
      return pending;
    };
    const verify = async (root: string, id: string) => {
      const [item, folder] = await Promise.all([
        get(id),
        usePathExclusion ? get(root).catch(() => null) : null,
      ]);
      // Live paths can rule a candidate out. Only matching ancestor IDs grant access.
      if (folder && outsideOneDriveFolder(item, folder))
        throw new HttpError(404, '선택한 OneDrive 폴더의 항목을 찾을 수 없습니다.');
      let cursor = item;
      for (let depth = 0; depth < 64; depth++) {
        if (!usable(cursor)) break;
        if (cursor.id === root) return item;
        if (!cursor.parentId || cursor.parentId === cursor.id) break;
        cursor = await get(cursor.parentId);
      }
      throw new HttpError(404, '선택한 OneDrive 폴더의 항목을 찾을 수 없습니다.');
    };
    return Object.assign(verify, {
      rememberChildren(parentId: string, children: OneDriveItem[]) {
        for (const child of children) {
          if (child.parentId === parentId && usable(child) && !reads.has(child.id))
            reads.set(child.id, Promise.resolve(child));
        }
      },
      prefetch(ids: string[], available: () => boolean) {
        for (const id of ids) {
          if (signal.aborted || !available()) break;
          if (reads.has(id) || speculative.has(id)) continue;
          const pending = read(id);
          speculative.set(id, pending);
          void pending.catch(() => {});
        }
      },
    });
  }

  callback.get(['/','/google'], async (req, res) => {
    const provider = req.path==='/google'?'google':'onedrive';
    const state = stateValue.safeParse(req.query.state);
    const cookie = req.headers.cookie?.split(';').map(s => s.trim())
      .find(s => s.startsWith(stateCookie + '='))?.slice(stateCookie.length + 1);
    let renewalTarget:string|null=null;
    const back = (status: string) => res.redirect(303, origin + '/?personalDrive=' + status + (provider==='google'?'&driveProvider=google':'')+(renewalTarget?'&renewedDrive='+renewalTarget:''));
    if (!(provider==='google'?googleConfigured:configured) || !state.success || cookie !== state.data) return back('failed');
    res.clearCookie(stateCookie, cookieOptions);
    const { rows: [pending] } = await db.query<{ account_id: string; session_hash: string; verifier: string;upgrade_drive:string|null;request_write:boolean;renewal_drive:string|null;renewal_revision:number|null;renewal_allow_legacy:boolean }>(
      'DELETE FROM personal_drive_oauth WHERE state_hash=$1 AND provider=$2 AND expires_at>now() RETURNING account_id,session_hash,verifier,upgrade_drive,request_write,renewal_drive,renewal_revision,renewal_allow_legacy',
      [sha256(state.data),provider],
    );
    if (!pending) return back('failed');
    renewalTarget=pending.renewal_drive;
    const active = await db.query(
      "SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.acnt_idntfr=$2 AND s.expry_dt>now() AND a.acnt_stts_cd='active'",
      [pending.session_hash, pending.account_id],
    );
    if (!active.rowCount) return back('failed');
    if (req.query.error === 'access_denied') return back('denied');
    const code = z.string().min(1).max(4096).safeParse(req.query.code);
    if (!code.success) return back('failed');
    try {
      const target=pending.upgrade_drive;
      const renew=pending.renewal_drive;
      const token = provider==='google'?await google.exchange(code.data,pending.verifier,state.data.startsWith('app031_')?'app':!!target||pending.request_write):await graph.exchange(code.data,pending.verifier,pending.request_write);
      if(provider==='onedrive'&&hasWriteScope(token)!==pending.request_write)return back('failed');
      const identity=await providerIdentity(provider,token.access);
      const expiry='refreshExpiresAt' in token&&typeof token.refreshExpiresAt==='number'?new Date(token.refreshExpiresAt):null;
      let upgradeRevision:number|undefined;
      if(target){
        if(provider==='google'?token.scope!==writeScope:!hasWriteScope(token))return back('failed');
        const prior=await connection({id:pending.account_id},target,undefined,provider);
        upgradeRevision=prior.credential_revision;
        const old=await validDriveToken(prior);
        if(await providerIdentity(provider,old.access)!==identity)return back('failed');
      }
      const entry:Pick<Connection,'id'|'account_id'|'provider'> = { id: randomUUID(), account_id: pending.account_id,provider };
      await transaction(db, async (tx) => {
        const current = await tx.query(
          "SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.acnt_idntfr=$2 AND s.expry_dt>now() AND a.acnt_stts_cd='active' FOR UPDATE OF a FOR SHARE OF s",
          [pending.session_hash, pending.account_id],
        );
        if (!current.rowCount) throw new HttpError(403, '연결을 다시 시작하세요.');
        if(renew){
          const locked=await connection({id:pending.account_id},renew,tx,provider);
          if(token.scope===appScope)Object.assign(token,{appRoot:googleToken.parse(accessToken(locked)).appRoot});
          if(locked.credential_revision!==pending.renewal_revision)throw new HttpError(409,'연결 설정이 변경되었습니다. 다시 열어 주세요.');
          if(locked.provider_identity_hash&&locked.provider_identity_hash!==identity)throw new HttpError(403,'기존과 같은 개인 계정으로 인증하세요.');
          // Legacy connections did not record the provider identity. A successful proof of every previously linked folder inside the new personal drive is required.
          if(!locked.provider_identity_hash&&(!pending.renewal_allow_legacy||selectedFolders(locked).length===0))throw new HttpError(403,'기존 연결 계정을 확인할 수 없습니다.');
          if(provider==='google'&&accessToken(locked).scope!==token.scope)throw new HttpError(403,'기존 Google Drive 권한을 확인하세요.');
          if(provider==='onedrive'&&hasWriteScope(accessToken(locked))!==hasWriteScope(token))throw new HttpError(403,'OneDrive 쓰기 권한을 확인할 수 없습니다.');
          await verifyRenewalFolders(locked,token.access);
          await tx.query('UPDATE personal_drive_connection SET sealed_token=$2,provider_identity_hash=$3,credential_expires_at=$4,credential_revision=credential_revision+1,reauth_required=false,auth_checked_at=now() WHERE id=$1',[locked.id,sealSecret(env,tokenContext(locked),JSON.stringify(token)),identity,expiry]);
          return;
        }
        if(target){
          const locked=await connection({id:pending.account_id},target,tx,provider);
          if(locked.credential_revision!==upgradeRevision||(locked.provider_identity_hash&&locked.provider_identity_hash!==identity))throw new HttpError(409,'연결 설정이 변경되었습니다. 다시 열어 주세요.');
          await tx.query('UPDATE personal_drive_connection SET sealed_token=$2,provider_identity_hash=$3,credential_expires_at=$4,credential_revision=credential_revision+1,reauth_required=false,auth_checked_at=now() WHERE id=$1',[locked.id,sealSecret(env,tokenContext(locked),JSON.stringify(token)),identity,expiry]);
          return;
        }
        const { rows: [row] } = await tx.query(
          'SELECT count(*)::int AS count FROM personal_drive_connection WHERE account_id=$1',
          [entry.account_id],
        );
        if (row.count >= connectionLimit) throw new HttpError(409, '연결 가능한 저장소 수를 초과했습니다.');
        if(token.scope===appScope){
          const result=await appCall(settings,token.access,'drive/v3/files?fields=id',JSON.stringify({name:'Cibo Drive · ChatGPT',mimeType:folderType,appProperties:{cibo:entry.id}}));
          Object.assign(token,{appRoot:googleId((await result.json()).id)});
        }
        await tx.query(
          "INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,provider_identity_hash,credential_expires_at,auth_checked_at) VALUES($1,$2,$4,$3,$5,$6,now())",
          [entry.id, entry.account_id, sealSecret(env, tokenContext(entry), JSON.stringify(token)),provider,identity,expiry],
        );
        if(token.scope===appScope)await tx.query("UPDATE personal_drive_connection SET root_id=$2,root_name='Cibo Drive · ChatGPT' WHERE id=$1",[entry.id,googleToken.parse(token).appRoot]);
      });
      if(token.scope===appScope&&!renew)return res.redirect(303,origin+'/?personalDrive=connected&driveProvider=google&appFiles=1');
      return back(renew?'renewed':target?'connected-write':'connected');
    } catch {
      return back('failed');
    }
  });

  router.use((_req, res, next) => {
    const user = res.locals.user as Actor;
    if (user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    res.locals.personalActor = user;
    next();
  });

  router.post('/copy-access',async(req,res)=>{
    const u=actor(res);
    if(!u.space_id||u.status!=='active')copy.deny();
    const p=copy.endpoint.parse(req.body);
    if(p.provider==='mybox')copy.deny();
    const root=selectedRoot(await connection(u,p.drive,undefined,p.provider),p.root);
    const owner={id:u.id,space_id:u.space_id};
    res.json(req.body.enable===undefined?{active:copy.active(owner,p)}:copy.grant(owner,p,root.name,z.boolean().parse(req.body.enable)));
  });
  copy.registerCopy(settings,async(u,p,item)=>{
    if(p.provider==='mybox')copy.deny();
    const provider=p.provider;
    const current=async()=>{
      const entry=await connection(u,p.drive,undefined,provider);
      selectedRoot(entry,p.root);
      return entry;
    };
    const entry=await current(),token=await validDriveToken(entry);
    const recheck=async()=>{if((await current()).provider_identity_hash!==entry.provider_identity_hash)copy.stale()};
    const signal=AbortSignal.timeout(60000);
    const access=token.access;
    if(provider==='google'){
      const browser=google.browser(access,signal),store=googleSyncStore(access,signal,settings.personalDriveFetch);
      const id=googleId(item);
      return {
        async mkdir(name,check){
          if(token.scope!==writeScope)copy.deny();
          await browser.requireWritableFolder(p.root,id);
          if(await store.find(id,name))copy.stale();
          await recheck();await check();return (await store.create(id,name)).id;
        },
        async list(folder,cursor){
          const page=await browser.folder(p.root,googleId(folder),false,cursor);
          await recheck();
          return {entries:page.entries,cursor:page.cursor};
        },
        async read(){
          const meta=await browser.copySource(p.root,id);
          copy.size(meta.size);
          const data=await store.readForCommit(id);
          const after=await browser.copySource(p.root,id);
          await recheck();
          if(after.version!==meta.version||data.length!==meta.size)copy.stale();
          return {data,name:meta.name};
        },
        async save(name,data,check,replace,overwrite){
          if(token.scope!==writeScope)copy.deny();
          await browser.requireWritableFolder(p.root,id);
          const prior=await store.find(id,name);
          if(prior){
            const file=await store.get(prior);
            if(file.name!==name||file.parents?.[0]!==id||!file.capabilities?.canEdit||file.mimeType.startsWith('application/vnd.google-apps.'))copy.deny();
            if(!replace(file.id,file.version))return null;
            await browser.requireWritableFolder(p.root,id);await recheck();await check();
            return store.update(file,{bytes:data,mime:file.mimeType});
          }
          if(overwrite)copy.stale();
          await browser.requireWritableFolder(p.root,id);await recheck();await check();
          return store.create(id,name,data);
        }
      };
    }
    const id=itemId(item),verify=()=>scope(access,signal)(p.root,id);
    return {
      async mkdir(name,check){
        if(!hasWriteScope(token)||!(await verify()).folder)copy.deny();
        await recheck();await check();return (await graph.createFolder(access,id,name,signal)).id;
      },
      async list(folder,cursor){
        if(!(await verify()).folder)copy.deny();
        const page=await graph.list(access,id,cursor,signal);
        await verify();await recheck();
        return {entries:page.entries.filter(f=>usable(f)&&f.parentId===id).map(publicItem),cursor:page.cursor};
      },
      async read(){
        const f=await verify();
        if(!f.file||!f.version)copy.deny();
        copy.size(f.size);
        const response=await graph.content(access,id,signal);
        const reader=response.body!.getReader(),chunks:Uint8Array[]=[];
        let length=0;
        try{
          for(;;){const part=await reader.read();if(part.done)break;
            length+=part.value.length;copy.size(length);chunks.push(part.value)}
        }finally{await reader.cancel().catch(()=>{})}
        if((await verify()).version!==f.version||length!==f.size)copy.stale();
        await recheck();return {data:Buffer.concat(chunks),name:f.name};
      },
      async save(name,data,check,replace,overwrite){
        if(!hasWriteScope(token)||!(await verify()).folder)copy.deny();
        let cursor:string|undefined;
        do{
          const page=await graph.list(access,id,cursor,signal);
          const found=page.entries.find(f=>f.name===name);
          if(found){
            if(!found.file||!found.version||!usable(found)||found.parentId!==id)copy.deny();
            if(!replace(found.id,found.version))return null;
            const live=await scope(access,signal)(p.root,found.id);
            if(live.parentId!==id||live.version!==found.version)copy.stale();
            await recheck();await check();
            return graph.replaceContent(access,found.id,found.version,data,signal);
          }
          cursor=page.cursor??undefined;
        }while(cursor);
        if(overwrite)copy.stale();
        await verify();await recheck();await check();
        return graph.upload(access,id,name,data,signal);
      }
    };
  });
  const box=mybox(settings);
  router.use('/mybox',box.router);
  const connections = async (user: Actor, tx?: PoolClient) => (await (tx ?? db).query<Connection>(
    `SELECT ${connectionFields} FROM personal_drive_connection p JOIN user_acnt a ON a.acnt_idntfr=p.account_id WHERE p.account_id=$1 AND a.acnt_stts_cd=$2 AND p.provider<>'mybox' ORDER BY p.created_at,p.id`,
    [user.id, 'active'],
  )).rows;
  const processFile=async(owner:string,hash:string,input:AppFileRequest):Promise<Record<string,unknown>>=>{
    if((input.name!==undefined||input.attachment)&&(!input.drive||!input.name||(!input.attachment&&!input.text)))copy.deny();
    const check=async(tx?:PoolClient)=>{
      const {rows:[token]}=await (tx??db).query("SELECT t.service_scopes FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr) WHERE t.tkn_sha256=$1 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr IS NULL AND t.oauth_clnt_id='cibo-chatgpt' AND t.pkce_challenge IS NULL AND t.expry_dt>now() AND a.acnt_stts_cd='active'",[hash,owner]);
      if(!token?.service_scopes?.includes('storage:read')||(input.name&&!token.service_scopes.includes('storage:write')))copy.deny();
    };
    await check();
    const entries=await connections({id:owner,status:'active',space_id:null});
    const drives=entries.filter(e=>e.provider==='google'&&e.root_id&& !e.reauth_required && accessToken(e).scope===appScope);
    const personal={id:owner,space_id:null};
    if(!input.drive){
      const folders=[...drives.map(e=>({provider:'google',drive:e.id,name:e.root_name})),
        ...(await box.list(personal)).map(({labels,...folder})=>({provider:'mybox',...folder}))];
      return {folders,next:folders.length?'Use drive and, only for MYBOX, root.':'Connect a Google app folder or grant personal MYBOX access.'};
    }
    if(input.root){
      const {drive,root}=input;
      const grant=(await box.list(personal)).find(g=>g.drive===drive&&g.root===root);
      if(!grant)throw new HttpError(403,'MYBOX 개인 폴더 조회를 허용하세요.');
      const page=(cursor?:string)=>box.browse(personal,{drive,root,cursor});
      const find=async(name:string)=>{
        let cursor:string|undefined;
        for(let i=0;i<10;i++){
          const result=await page(cursor);
          const match=result.entries.find(e=>e.name.normalize('NFC')===name.normalize('NFC'));
          if(match||!result.cursor)return match;
          cursor=result.cursor;
        }
        throw new HttpError(409,'항목이 많습니다. 더 작은 시험 폴더를 선택하세요.');
      };
      const read=async(item:string,expected?:string)=>{
        await check();
        const ticket=await box.pin(personal,{drive,root,item});
        const {data,file}=await box.bytes(personal,drive,root,item,true,ticket);
        await check();
        if(data.length>binaryLimit)throw new HttpError(413,'8 MiB 이하의 파일만 검증할 수 있습니다.');
        return digestResult(item,file.name,data,expected);
      };
      if(input.name){
        if(!grant.create||!grant.readOriginal)throw new HttpError(403,'MYBOX 원본 읽기와 새 파일 생성을 모두 허용하세요.');
        const name=nameOf(input.name);
        const ticket=await box.pin(personal,{drive,root,parent:root,name});
        if(await find(name))throw duplicateFile();
        const {data}=await receiveAttachment(settings,input);
        await check();
        await box.create(personal,drive,root,root,name,data,check,ticket.version);
        const sourceSha256=sha256(data);
        try{
          const item=await find(name);
          if(item&&!item.folder)return {created:true,sourceSha256,...await read(item.id,sourceSha256)};
        }catch{ /* The write already succeeded. Never repeat it. */ }
        return {created:true,name,sourceSha256,verified:false,next:'List and verify by ID. Do not create again.'};
      }
      if(input.file)return read(input.file,input.expectedSha256);
      const result=await page();
      await check();
      return {files:result.entries.filter(e=>!e.folder).map(({id,name,size})=>({id,name,size})),more:!!result.cursor};
    }
    const entry=drives.find(e=>e.id===input.drive);
    if(!entry)throw new HttpError(403,'전용 폴더를 연결하세요.');
    const t=googleToken.parse(await validDriveToken(entry));
    const root=googleId(entry.root_id);
    if(t.scope!==appScope||t.appRoot!==root)copy.deny();
    const verify=async(tx?:PoolClient)=>{
      await check(tx);
      const live=await connection({id:owner},entry.id,tx,'google');
      if(live.root_id!==root||live.credential_revision!==entry.credential_revision||live.reauth_required)copy.deny();
    };
    const call=(path:string,body?:BodyInit)=>appCall(settings,t.access,path,body);
    const base='drive/v3/files/';
    const meta=await (await call(base+root+'?fields=trashed,mimeType,appProperties')).json();
    if(meta.trashed!==false||meta.mimeType!==folderType||meta.appProperties?.cibo!==entry.id)copy.deny();
    const inFolder="'"+root+"' in parents and trashed=false";
    const requireUnusedName=async(name:string)=>{
      // Search the whole folder, including files outside the first listing page.
      const variants=new Set([name,name.normalize('NFC'),name.normalize('NFD')]);
      const names=[...variants].map(n=>"name='"+n.replaceAll("'","\\'")+"'").join(' or ');
      const params=new URLSearchParams({
        q:inFolder+' and ('+names+')',fields:'files(id),nextPageToken,incompleteSearch',pageSize:'1',
      });
      const existing=await (await call('drive/v3/files?'+params)).json().catch(()=>null);
      if(!Array.isArray(existing?.files)||existing.incompleteSearch||(existing.nextPageToken && !existing.files.length))
        throw new HttpError(409,'같은 이름의 파일이 있는지 확인하지 못해 저장하지 않았습니다.');
      if(existing.files.length)throw duplicateFile();
    };
    if(input.attachment){
      const {data,type,name}=await receiveAttachment(settings,input);
      await requireUnusedName(name);
      await verify();
      const start=await call('upload/drive/v3/files?uploadType=resumable&fields=id,name,size,sha256Checksum',
        JSON.stringify({name,parents:[root],mimeType:type,appProperties:{cibo:entry.id}}));
      const location=new URL(start.headers.get('location')??'about:blank');
      if(location.origin!=='https://www.googleapis.com'||location.username||location.password||
         location.pathname!=='/upload/drive/v3/files'||!location.searchParams.has('upload_id'))throw uncertain();
      await verify();
      const uploaded=await (settings.personalDriveFetch??fetch)(location,{
        method:'PUT',body:new Uint8Array(data),headers:{'Content-Type':type,Authorization:'Bearer '+t.access},
        redirect:'error',signal:AbortSignal.timeout(45000)
      }).catch(()=>{throw uncertain();});
      if(!uploaded.ok)throw uncertain();
      const saved=await uploaded.json().catch(()=>{throw uncertain();});
      const id=googleId(saved.id);
      const sourceSha256=sha256(data);
      await verify();
      return {created:true,id,name,size:data.length,sourceSha256,sha256:saved.sha256Checksum,
        verified:saved.name===name&&Number(saved.size)===data.length&&saved.sha256Checksum===sourceSha256};
    }
    if(input.name){
      const name=nameOf(input.name).normalize('NFC');
      const text=input.text!;
      // Drive allows duplicate names. Serialize the check and create across API workers.
      return transaction(db,async tx=>{
        const {rows:[lock]}=await tx.query(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 857130)) AS acquired',
          [JSON.stringify([root,name])],
        );
        if(!lock?.acquired)throw new HttpError(409,'같은 이름의 파일을 저장 중입니다. 목록에서 결과를 확인하세요.');
        await requireUnusedName(name);
        await verify(tx);
        const form=new FormData();
        form.append('metadata',new Blob([JSON.stringify({name,parents:[root],mimeType:'text/plain',appProperties:{cibo:entry.id}})],{type:'application/json'}));
        form.append('file',new Blob([text],{type:'text/plain'}),name);
        const encoded=new Response(form);
        const type=encoded.headers.get('content-type')!.replace('multipart/form-data','multipart/related');
        const result=await call('upload/drive/v3/files?uploadType=multipart&fields=id,name,size,sha256Checksum',new Blob([await encoded.arrayBuffer()],{type})).catch(()=>{throw uncertain();});
        const saved=await result.json().catch(()=>null);
        if(!saved?.id)throw uncertain();
        return {id:googleId(saved.id),name:saved.name,verified:saved.name===name&&Number(saved.size)===Buffer.byteLength(text)&&saved.sha256Checksum===sha256(text)};
      });
    }
    if(input.file){
      const path=base+googleId(input.file);
      const file=await (await call(path+'?fields=name,size,parents,mimeType,trashed,appProperties,sha256Checksum')).json();
      if(file.trashed!==false||!file.parents?.includes(root)||file.appProperties?.cibo!==entry.id||!(Number(file.size)<=binaryLimit))copy.deny();
      if(file.mimeType==='text/plain'&&Number(file.size)<=65536){
        const content=await (await call(path+'?alt=media')).text();
        await verify();
        if(sha256(content)!==file.sha256Checksum)copy.stale();
        return {name:file.name,content};
      }
      const bytes=await boundedOriginal(await call(path+'?alt=media'),Number(file.size));
      await verify();
      if(sha256(bytes)!==file.sha256Checksum)copy.stale();
      return digestResult(input.file,file.name,bytes,input.expectedSha256);
    }
    const q=inFolder+" and appProperties has { key='cibo' and value='"+entry.id+"' }";
    const page=await (await call('drive/v3/files?'+new URLSearchParams({q,fields:'files(id,name,size)',orderBy:'createdTime desc',pageSize:'50'}))).json();
    await verify();
    return {files:page.files};
  };
  // Limit concurrent binary transfers on the single small API instance.
  let transferring=false;
  appFiles.set(settings,async(owner,hash,input)=>{
    if(!input.attachment&&!input.file)return processFile(owner,hash,input);
    if(transferring)throw new HttpError(429,'파일 전송 중입니다. 한 번에 한 파일씩 처리하세요.');
    transferring=true;
    const provider=input.root?'mybox':'google';
    const action=input.attachment?'save':'read';
    try{
      const result=await processFile(owner,hash,input);
      console.info('personal_file',provider,action,result.verified??'checked');
      return result;
    }catch(error){
      console.warn('personal_file',provider,action,error instanceof HttpError?error.status:'failed');
      throw error;
    }finally{transferring=false;}
  });
  router.get('/', async (_req, res) => {
    const user=actor(res);
    const boxes=box.enabled?(await db.query("SELECT * FROM personal_drive_connection WHERE account_id=$1 AND provider='mybox' ORDER BY created_at,id",[user.id])).rows.map(row=>box.present(row,user)):[];
    const present=(entry:Connection)=>{
      const info=publicConnection(entry);
      if(entry.provider!=='onedrive')return info;
      try { return {...info,writeAccess:hasWriteScope(accessToken(entry))}; }
      catch { return info; } // Allow renewal when stored credentials cannot be opened.
    };
    res.json({ providers: [{ id: 'onedrive', configured }, {id:'google',configured:googleConfigured},{id:'mybox',configured:box.enabled}], connections: [...(await connections(user)).map(present),...boxes] });
  });

  router.get('/auth-notices',async(_req,res)=>{
    const user=actor(res);
    const rows=await connections(user);
    await Promise.all(rows.filter(row=>!row.reauth_required&&(row.provider==='google'?googleConfigured:configured)).map(async row=>{
      const claimed=await db.query("UPDATE personal_drive_connection SET auth_checked_at=now() WHERE id=$1 AND account_id=$2 AND credential_revision=$3 AND (auth_checked_at IS NULL OR auth_checked_at<now()-interval '1 hour') RETURNING id",[row.id,user.id,row.credential_revision]);
      if(!claimed.rowCount)return;
      try{
        const valid=await validDriveToken(row);
        const identity=await providerIdentity(row.provider,valid.access);
        if(row.provider_identity_hash&&row.provider_identity_hash!==identity)throw new HttpError(403,'기존 개인 계정이 변경되었습니다.');
        await db.query('UPDATE personal_drive_connection SET provider_identity_hash=$3,reauth_required=false WHERE id=$1 AND credential_revision=$2',[row.id,row.credential_revision,identity]);
      }catch(error){if(authError(error))await db.query('UPDATE personal_drive_connection SET reauth_required=true WHERE id=$1 AND credential_revision=$2',[row.id,row.credential_revision]);}
    }));
    if(box.enabled)await box.checkAuth(user);
    const fresh=[...(await connections(user)).map(publicConnection),...(box.enabled?(await db.query("SELECT * FROM personal_drive_connection WHERE account_id=$1 AND provider='mybox'",[user.id])).rows.map(row=>box.present(row,user)):[])];
    res.json(fresh.filter(row=>row.auth.state!=='ok').map(({id,provider,rootName,auth})=>({id,provider,rootName,auth})));
  });

  router.post('/start', async (req, res) => {
    const provider=req.body?.provider;
    if (provider !== 'onedrive' && provider !== 'google') throw new HttpError(400, '지원하는 플러그인을 선택하세요.');
    requireProvider(provider);
    const user = actor(res);
    const upgrade=req.body?.upgradeDrive===undefined?null:parse(z.uuid(),req.body.upgradeDrive,'연결을 확인하세요.');
    const renew=req.body?.renewDrive===undefined?null:parse(z.uuid(),req.body.renewDrive,'연결을 확인하세요.');
    if(renew&&upgrade)throw new HttpError(400,'연결 요청을 확인하세요.');
    const prior=renew?await connection(user,renew,undefined,provider):null;
    const requestWrite=!!upgrade || (prior
      ? (provider==='google' ? accessToken(prior).scope===writeScope : hasWriteScope(accessToken(prior)))
      : req.body?.write===true);
    let legacy=!!prior&&!prior.provider_identity_hash;
    if(prior&&legacy){
      try{
        const valid=await validDriveToken(prior);
        const identity=await providerIdentity(provider,valid.access);
        const saved=await db.query('UPDATE personal_drive_connection SET provider_identity_hash=$3 WHERE id=$1 AND credential_revision=$2 AND provider_identity_hash IS NULL',[prior.id,prior.credential_revision,identity]);
        if(saved.rowCount)legacy=false;
      }catch(error){if(!authError(error))throw error;}
    }
    if(legacy&&prior){
      if(!selectedFolders(prior).length)throw new HttpError(409,'기존 계정을 확인할 수 없습니다.');
      if(req.body?.confirmLinkedFolders!==true){res.json({requiresConfirmation:true});return;}
    }
    if(upgrade){
      const current=await connection(user,upgrade,undefined,provider);
      const currentToken=await validDriveToken(current);
      if(provider==='google'?currentToken.scope===writeScope:hasWriteScope(currentToken)){
        res.json({alreadyWritable:true});
        return;
      }
    }
    if (!renew&&!upgrade&&(await connections(user)).length >= connectionLimit)
      throw new HttpError(409, '개인 드라이브 연결은 최대 8개까지 추가할 수 있습니다.');
    const appMode=provider==='google'&&!upgrade&&(prior?accessToken(prior).scope===appScope:req.body.appFiles===true);
    const state = (appMode?'app031_':'regular')+nonce().slice(7), verifier = nonce();
    await transaction(db, async (tx) => {
      await tx.query('DELETE FROM personal_drive_oauth WHERE expires_at<=now() OR session_hash=$1', [sessionDigest(req)]);
      await tx.query(
        "INSERT INTO personal_drive_oauth(state_hash,account_id,session_hash,verifier,expires_at,provider,upgrade_drive,request_write,renewal_drive,renewal_revision,renewal_allow_legacy) VALUES($1,$2,$3,$4,now()+interval '10 minutes',$5,$6,$7,$8,$9,$10)",
        [sha256(state), user.id, sessionDigest(req), verifier,provider,upgrade,requestWrite,renew,prior?.credential_revision??null,legacy&&req.body?.confirmLinkedFolders===true],
      );
    });
    res.cookie(stateCookie, state, { ...cookieOptions, maxAge: 600000 });
    const challenge=createHash('sha256').update(verifier).digest('base64url');
    res.json({ url: provider==='google'?google.authorize(state,challenge,appMode?'app':requestWrite):graph.authorize(state,challenge,requestWrite) });
  });

  // Validate the provider target before acquiring the account lock. Never
  // detach the old root until its replacement is validated and saved.
  function saveRoot(user:Actor,entry:Connection,target:DriveRoot,replace:unknown,explicitAdd:boolean,confirmation?:unknown) {
    const old=replace===undefined?undefined:entry.provider==='google'?googleId(replace):itemId(replace);
    return changeFolders(user,entry.id,entry.provider,roots=>{
      const index=roots.findIndex(r=>r.id===old);
      if(old!==undefined&&index<0)throw new HttpError(409,'기존 폴더 연결이 변경되었습니다. 설정을 다시 열어 주세요.');
      if(roots.some(r=>r.id===target.id)){
        if(old!==undefined||explicitAdd)throw new HttpError(409,'이미 연결된 폴더입니다.');
        return roots;
      }
      if(index>=0)return roots.map((r,i)=>i===index?target:r);
      if(roots.length>=folderLimit)throw new HttpError(409,'연결당 최대 8개 폴더를 추가할 수 있습니다.');
      if(entry.provider==='google'&&roots.length&&!explicitAdd)throw new HttpError(409,'폴더 추가 또는 변경을 선택하세요.');
      return [...roots,target];
    },old,confirmation);
  }
  function detachRoot(user:Actor,id:string,provider:Connection['provider'],root:string,confirmation?:unknown){
    return changeFolders(user,id,provider,roots=>{
      if(!roots.some(r=>r.id===root))throw new HttpError(404,'연결된 폴더를 찾을 수 없습니다.');
      return roots.filter(r=>r.id!==root);
    },root,confirmation);
  }
  // The picker only lists folders. Browsing files requires a connected root.
  async function googleSession(req:Request,res:Response,timeout=20000) {
    const user=actor(res),entry=await connection(user,findId(req),undefined,'google');
    const token=await validDriveToken(entry);
    const browser=google.browser(token.access,AbortSignal.timeout(timeout));
    async function recheck(){
      const latest=await connection(user,entry.id,undefined,'google');
      if(JSON.stringify(selectedFolders(latest))!==JSON.stringify(selectedFolders(entry)))throw new HttpError(409,'연결 폴더가 변경됐습니다. 다시 열어 주세요.');
    }
    return {entry,browser,recheck,user,token};
  }
  async function createGoogleItem(req:Request,res:Response,upload:boolean){
    const {entry,browser,token,recheck}=await googleSession(req,res,60000);
    if(token.scope!==writeScope)throw new HttpError(403,'Google Drive 쓰기 권한이 필요합니다.');
    const root=selectedRoot(entry,req.query.root).id;
    const parent=googleId(upload?req.query.folder:req.body?.parent);
    const name=nameOf(upload?req.query.name:req.body?.name);
    if(upload&&(!Buffer.isBuffer(req.body)||!req.body.length))
      throw new HttpError(400,'업로드할 파일을 선택하세요.');
    const store=googleSyncStore(token.access,AbortSignal.timeout(60000),settings.personalDriveFetch);
    await browser.requireWritableFolder(root,parent);
    if(await store.find(parent,name))throw new HttpError(409,'같은 이름이 있습니다. 다른 이름을 사용하세요.');
    await browser.requireWritableFolder(root,parent);
    await recheck();
    const saved=await store.create(parent,name,upload?req.body:undefined);
    res.status(201).json({id:saved.id,name:saved.name});
  }
  router.post('/google/:id/folders',(req,res)=>createGoogleItem(req,res,false));
  router.post('/google/:id/upload',express.raw({type:'application/octet-stream',limit:uploadLimit}),
    (req,res)=>createGoogleItem(req,res,true));
  async function changeGoogleFile(req:Request,res:Response,trash:boolean){
    const {entry,browser,token,recheck}=await googleSession(req,res);
    if(token.scope!==writeScope&&token.scope!==appScope)throw new HttpError(403,'Google Drive 쓰기 권한이 필요합니다.');
    const root=selectedRoot(entry,req.query.root).id;
    const id=googleId(req.query.item);
    const target=await browser.requireFileChange(root,id,trash);
    if(token.scope===appScope&&(root!==googleToken.parse(token).appRoot||target.parent!==root||
       target.appOwner!==entry.id||target.rootOwner!==entry.id))copy.deny();
    const store=googleSyncStore(token.access,AbortSignal.timeout(20000),settings.personalDriveFetch);
    const file=await store.get(id);
    if(req.get('If-Match')!=='"'+target.version+'"' || file.version!==target.version ||
       file.parents?.length!==1 || file.parents[0]!==target.parent)
      throw new HttpError(409,'파일이 변경됐습니다. 새로고침 후 다시 선택하세요.');
    const name=trash?undefined:nameOf(req.body?.name);
    if(name && name!==file.name && await store.find(target.parent,name))
      throw new HttpError(409,'같은 이름이 있습니다. 다른 이름을 사용하세요.');
    await browser.requireFileChange(root,id,trash);
    await recheck();
    await store.changeFile(file,trash?{trashed:true}:{name:name!});
    res.json({id});
  }
  router.post('/google/:id/file-change',(req,res)=>changeGoogleFile(req,res,false));
  router.delete('/google/:id/file',(req,res)=>changeGoogleFile(req,res,true));
  // On a revisit, signal verified folder access before loading the children.
  // The leading whitespace keeps the response valid JSON even behind a buffering proxy.
  async function folderResponse(req: Request, res: Response, load: (authorized: () => void) => Promise<object>) {
    function authorized(){
      if(req.get('X-Cibo-Folder-Preview') !== '1')return;
      res.set({'Cache-Control':'private, no-store','X-Cibo-Folder-Access':'verified'}).type('application/json');
      res.write(' ');
    }
    try {
      const data=await load(authorized);
      if(res.headersSent)res.end(JSON.stringify(data));
      else res.json(data);
    } catch(error){
      if(!res.headersSent)throw error;
      res.end(JSON.stringify({error:error instanceof HttpError?error.message:'폴더 목록을 다시 확인하세요.'}));
    }
  }
  router.get(['/google/:id/folder','/google/:id/picker'],async(req,res)=>{
    const {entry,browser,recheck,token}=await googleSession(req,res);
    const selecting=req.path.endsWith('/picker')||(!entry.root_id&&req.query.root===undefined);
    const root=selecting?await browser.root():selectedRoot(entry,req.query.root).id;
    const folder=req.query.folder===undefined?root:googleId(req.query.folder);
    const cursor=parse(z.string().min(1).max(4096).optional(),req.query.cursor,'페이지 위치를 확인하세요.');
    const query=parse(z.string().trim().max(200),req.query.q??'','검색어를 확인하세요.');
    await folderResponse(req,res,async authorized=>{
    const result=await browser.folder(root,folder,selecting,cursor,query,selecting?undefined:authorized);
    await recheck();
    const binding=selecting?null:await svn.lookup({drive:entry.id,account:entry.account_id,root},result.trail.map(f=>f.id));
    // A binding under another selected root must never expose its repository
    // details here, but it still prevents an overlapping connection.
    let svnBlocked=false;
    if(!selecting&&!binding&&entry.additional_roots.length){
      const other=await db.query('SELECT folder_id FROM google_svn_binding WHERE drive_id=$1 AND root_id<>$2',[entry.id,root]);
      if(other.rows.length){
        const chain=await browser.ancestry(await browser.root(),folder);
        if(!chain.includes(root))throw new HttpError(409,'폴더 경로가 변경됐습니다. 다시 열어 주세요.');
        svnBlocked=other.rows.some(row=>chain.includes(row.folder_id));
      }
    }
    const folderIds=selecting?[]:result.entries.filter(item=>item.folder).map(item=>item.id);
    const linked=new Set<string>();
    if(folderIds.length){
      const {rows}=await db.query(`SELECT b.folder_id FROM google_svn_binding b
        JOIN personal_drive_connection d ON d.id=b.drive_id
        JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
        WHERE d.id=$1 AND d.account_id=$2 AND b.root_id=$3 AND b.folder_id=ANY($4::text[])`,
        [entry.id,entry.account_id,root,folderIds]);
      for(const row of rows)linked.add(row.folder_id);
    }
    const appFileEdit=!selecting&&token.scope===appScope&&root===googleToken.parse(token).appRoot&&folder===root;
    const entries=result.entries.map(({appOwner,...item})=>{
      if(token.scope===appScope&&(!appFileEdit||appOwner!==entry.id))return {...item,canRename:false,canTrash:false};
      return item.folder&&linked.has(item.id)?{...item,svnLinked:true}:item;
    });
    if(!selecting)await attachLabelIds(db,actor(res).space_id,entries.filter(i=>i.available!==false),entry.id);
    return {...result,entries,selecting,svnBlocked,appFileEdit,syncWritable:token.scope===writeScope,parentId:result.trail.at(-2)?.id??null,svn:binding?{...binding,task:tasks.get(taskScope(req,entry,root,binding.id)),folderName:result.trail.find(f=>f.id===binding.folderId)?.name}:null};
    });
  });
  router.post('/google/:id/svn',async(req,res)=>{
    const {entry,browser,recheck}=await googleSession(req,res);
    const root=selectedRoot(entry,req.query.root).id;
    const result=await svn.link({drive:entry.id,account:entry.account_id,root},browser,googleId(req.query.folder),req.body);
    await recheck();
    res.status(201).json(result);
  });
  // Include disabled bindings as well. Listing must never grant or revoke access.
  router.get('/google/:id/svn', async (req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const roots=new Map(selectedFolders(entry).map(r=>[r.id,r.name]));
    const {rows}=await db.query<{
      id:string;root:string;folderId:string;directory:string;address:string;grantLabel:string|null;historyEnabled:boolean;wbsFile:string|null;
    }>(`SELECT b.id,b.root_id AS root,b.folder_id AS "folderId",b.directory,s.address,
               b.mcp_review_label AS "grantLabel",b.mcp_history AS "historyEnabled",b.mcp_wbs_file AS "wbsFile"
        FROM google_svn_binding b JOIN personal_svn_connection s ON s.id=b.svn_id
        WHERE b.drive_id=$1 AND s.account_id=$2 AND b.root_id=ANY($3::text[])
        ORDER BY b.root_id,b.directory,b.id`,[entry.id,entry.account_id,[...roots.keys()]]);
    const nested=rows.filter(r=>r.folderId!==r.root);
    const names=new Map<string,string>();
    // Keep the revoke control available even if Google cannot resolve a name.
    if(nested.length){
      const token=await validDriveToken(entry).catch(()=>null);
      if(token){
        const signal=AbortSignal.timeout(5000);
        const browser=google.browser(token.access,signal);
        for(let i=0;i<nested.length&&!signal.aborted;i+=4){
          await Promise.all(nested.slice(i,i+4).map(async r=>{
            const name=await browser.folderLabel(r.root,r.folderId).catch(()=>null);
            if(name)names.set(r.id,name);
          }));
        }
      }
    }
    res.set('Cache-Control','private, no-store').json({bindings:rows.map(r=>({
      id:r.id,root:r.root,rootName:roots.get(r.root),directory:r.directory,address:r.address,
      folderName:r.folderId===r.root?roots.get(r.root):names.get(r.id)??r.grantLabel,
      reviewEnabled:r.grantLabel!==null,historyEnabled:r.historyEnabled,wbsFile:r.wbsFile,
    }))});
  });
  // Only the signed-in owner can grant access. Revocation works even when
  // Google credentials have expired or the source folder is inaccessible.
  router.post('/google/:id/svn/:binding/review-access',async(req,res)=>{
    const user=actor(res), entry=await connection(user,findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    const id=parse(z.uuid(),req.params.binding,'연결을 확인하세요.');
    const enabled=parse(z.boolean(),req.body?.enabled,'검토 권한을 확인하세요.');
    const args=[entry.id,root,id];
    const where='drive_id=$1 AND root_id=$2 AND id=$3';
    let label:string|null=null;
    if(enabled){
      const {rows:[link]}=await db.query('SELECT folder_id FROM google_svn_binding WHERE '+where,args);
      if(!link)throw new HttpError(404,'연결을 확인하세요.');
      const browser=google.browser((await validDriveToken(entry)).access,AbortSignal.timeout(20000));
      label=await browser.folderLabel(root,link.folder_id);
    }
    const result=await db.query('UPDATE google_svn_binding SET mcp_review_label=$4,mcp_history=(mcp_history AND $4::text IS NOT NULL),mcp_wbs_file=CASE WHEN $4::text IS NULL THEN NULL ELSE mcp_wbs_file END WHERE '+where,[...args,label]);
    if(!result.rowCount)throw new HttpError(404,'연결을 확인하세요.');
    res.json({enabled});
  });
  router.post('/google/:id/svn/:binding/history-access',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    const id=parse(z.uuid(),req.params.binding,'연결을 확인하세요.');
    const enabled=parse(z.boolean(),req.body?.enabled,'이력 조회 권한을 확인하세요.');
    const result=await db.query(
      'UPDATE google_svn_binding SET mcp_history=$4 WHERE drive_id=$1 AND root_id=$2 AND id=$3 AND mcp_review_label IS NOT NULL',
      [entry.id,root,id,enabled]);
    if(!result.rowCount)throw new HttpError(404,'검토를 허용한 연결을 확인하세요.');
    res.json({enabled});
  });
  const review = googleSvnReview(db,async(account,drive,root,id)=>{
    const entry=await connection({id:account},drive,undefined,'google');
    selectedRoot(entry,root);
    const browser=google.browser((await validDriveToken(entry)).access,AbortSignal.timeout(90000));
    return svn.compare({drive,account,root},browser,id,true);
  });
  const recentHistory=createSvnHistory();
  async function history(token:string,account:string,id:string){
    const grant=await review.grant(token,id);
    if(!grant?.history||grant.account!==account)return null;
    const {row,password}=await personalSvnCredentials(settings,grant.svnId,account);
    const url=directoryUrl(row.address,grant.directory);
    const entries=await recentHistory(url,row.username,password);
    const valid=async()=>{
      const current=await review.grant(token,id);
      if(!current?.history||current.account!==account||current.svnId!==grant.svnId||
        current.root!==grant.root||current.directory!==grant.directory)return false;
      const fresh=await personalSvnCredentials(settings,current.svnId,account);
      return fresh.row.sealed_password===row.sealed_password && fresh.row.address===row.address;
    };
    return {entries,path:url.href,valid};
  }
  // A review grant covers metadata only. Workbook access is per file and
  // can be revoked without a live Google session.
  async function workbookLink(drive:string,root:string,id:string){
    const {rows:[link]}=await db.query(
      'SELECT folder_id,mcp_wbs_file,sync_state FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3 AND mcp_review_label IS NOT NULL',
      [drive,root,id]);
    if(!link)throw new HttpError(404,'먼저 에이전트 검토를 허용하세요.');
    return link;
  }
  router.post('/google/:id/svn/:binding/wbs-access',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    const id=parse(z.uuid(),req.params.binding,'연결을 확인하세요.');
    const file=req.body?.fileId===null?null:googleId(req.body?.fileId);
    const link=await workbookLink(entry.id,root,id);
    if(file){
      const browser=google.browser((await validDriveToken(entry)).access,AbortSignal.timeout(20000));
      await browser.workbook(root,link.folder_id,file,link.sync_state.ignore??[]);
    }
    const ok=await db.query('UPDATE google_svn_binding SET mcp_wbs_file=$4 WHERE drive_id=$1 AND root_id=$2 AND id=$3 AND folder_id=$5 AND mcp_review_label IS NOT NULL',
      [entry.id,root,id,file,link.folder_id]);
    if(!ok.rowCount)throw new HttpError(409,'연결을 다시 확인하세요.');
    res.json({fileId:file});
  });
  async function workbook(tokenHash:string,account:string,id:string){
    const grant=await review.grant(tokenHash,id);
    if(!grant||grant.account!==account)return null;
    const {drive,root}=grant;
    const entry=await connection({id:account},drive,undefined,'google');
    selectedRoot(entry,root);
    const link=await workbookLink(drive,root,id);
    const file=link.mcp_wbs_file;
    if(!file)return null;
    const signal=AbortSignal.timeout(30000);
    const token=await validDriveToken(entry);
    const browser=google.browser(token.access,signal);
    const inspect=()=>browser.workbook(root,link.folder_id,file,link.sync_state.ignore??[]);
    const before=await inspect();
    const data=await googleSyncStore(token.access,signal,settings.personalDriveFetch).readForCommit(file);
    if(before.size!==data.length||before.checksum&&before.checksum!==createHash('sha256').update(data).digest('hex'))
      throw new HttpError(409,'WBS 변경 감지');
    const rows=await readWbsRows(data);
    const valid=async()=>{
      const latest=await inspect();
      const current=await workbookLink(drive,root,id);
      return JSON.stringify(before)===JSON.stringify(latest)&&current.mcp_wbs_file===file&&current.folder_id===link.folder_id&&
        JSON.stringify(current.sync_state)===JSON.stringify(link.sync_state)&&
        (await review.grant(tokenHash,id))?.account===account;
    };
    return {...before,rows,valid};
  }
  router.post('/google/:id/svn/:binding/compare',async(req,res)=>{
    const {entry,browser,recheck,token}=await googleSession(req,res,90000);
    const root=selectedRoot(entry,req.query.root).id;
    const result=await svn.compare({drive:entry.id,account:entry.account_id,root},browser,req.params.binding);
    await recheck();
    res.json({...result,writable:token.scope===writeScope});
  });
  router.post('/google/:id/svn/:binding/ignore',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    res.json(await svn.updateIgnore({drive:entry.id,account:entry.account_id,root},req.params.binding,req.body));
  });
  const commits=googleCommits(settings,settings.personalSvnRemote);
  const proposals=commitRequests(settings.origin,commits,review.grant,async(scope,check)=>{
    const entry=await connection({id:scope.account},scope.drive,undefined,'google');
    selectedRoot(entry,scope.root);
    const token=await validDriveToken(entry);
    const signal=AbortSignal.timeout(180000);
    return {scope,browser:google.browser(token.access,signal),store:googleSyncStore(token.access,signal,settings.personalDriveFetch),recheck:check};
  });
  router.get('/google-commit-requests/:requestId',async(req,res)=>{
    res.set('Cache-Control','no-store').json(await proposals.inspect(actor(res).id,req.params.requestId));
  });
  router.post('/google-commit-requests/:requestId',async(req,res)=>{
    const action=parse(z.enum(['approve','reject']),req.body?.action,'승인 여부를 확인하세요.');
    res.json(await proposals.decide(actor(res).id,req.params.requestId,sessionDigest(req),action));
  });
  async function commitAccess(req: Request,res: Response) {
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    const id=parse(z.uuid(),req.params.binding,'SVN 연결을 확인하세요.');
    const change=req.method==='POST'
      ?parse(z.object({enabled:z.boolean(),version:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),req.body,'커밋 설정을 다시 확인하세요.')
      :undefined;
    res.set('Cache-Control','private, no-store').json(await commits.permission(taskScope(req,entry,root,id),change));
  }
  router.get('/google/:id/svn/:binding/commit-access',commitAccess);
  router.post('/google/:id/svn/:binding/commit-access',commitAccess);
  router.get('/google/:id/svn/:binding/commit',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    await checkBinding(entry,root,req.params.binding);
    res.json(await commits.status(taskScope(req,entry,root,req.params.binding)));
  });
  router.post('/google/:id/svn/:binding/commit/:action',async(req,res)=>{
    const {entry,browser,token,recheck}=await googleSession(req,res,180000);
    const root=selectedRoot(entry,req.query.root).id;
    await checkBinding(entry,root,req.params.binding);
    const scope=taskScope(req,entry,root,req.params.binding);
    const store=googleSyncStore(token.access,AbortSignal.timeout(180000),settings.personalDriveFetch);
    const ctx={scope,browser,store,recheck};
    const action=req.params.action;
    if(action==='preview')return res.json(await commits.preview(ctx,req.body));
    if(!['approve','verify'].includes(action))throw new HttpError(404,'작업을 확인하세요.');
    res.status(202).json(await commits.start(ctx,req.body,action==='verify'));
  });
  router.post('/google/:id/svn/:binding/apply',async(req,res)=>{
    const {entry,browser,token}=await googleSession(req,res,180000);
    const root=selectedRoot(entry,req.query.root).id;
    const store=googleSyncStore(token.access,AbortSignal.timeout(180000),settings.personalDriveFetch);
    const binding=req.params.binding,body=req.body;
    const scope={drive:entry.id,account:entry.account_id,root};
    const requestId=req.get('X-Cibo-Sync-Task');
    if(requestId){
      await checkBinding(entry,root,binding);
      const task=tasks.start(taskScope(req,entry,root,binding),requestId,body,
        report=>svn.apply(scope,browser,binding,store,token.scope===writeScope,body,report));
      res.status(202).json({task});
      return;
    }
    const results=await svn.apply(scope,browser,binding,store,token.scope===writeScope,body);
    res.json({results});
  });
  router.get('/google/:id/svn/:binding/task',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    const root=selectedRoot(entry,req.query.root).id;
    await checkBinding(entry,root,req.params.binding);
    const task=tasks.get(taskScope(req,entry,root,req.params.binding));
    res.json({task:task??null});
  });
  router.delete('/google/:id/svn/:binding',async(req,res)=>{
    const entry=await connection(actor(res),findId(req),undefined,'google');
    await svn.disconnect({drive:entry.id,account:entry.account_id,root:selectedRoot(entry,req.query.root).id},req.params.binding);
    res.sendStatus(204);
  });
  function sendFolderChange(res:Response,result:Awaited<ReturnType<typeof changeFolders>>){
    if('svnImpact' in result)return res.status(409).json({...result,error:'새 범위를 벗어나는 SVN 연결을 확인하세요.'});
    return res.json(result);
  }
  router.post('/google/:id/root',async(req,res)=>{
    const {user,entry,browser}=await googleSession(req,res);
    const target=await browser.choose(googleId(req.body?.folder));
    sendFolderChange(res,await saveRoot(user,entry,target,req.body?.replace,req.body?.add===true,req.body?.confirmSvn));
  });
  router.delete('/google/:id/root',async(req,res)=>{
    sendFolderChange(res,await detachRoot(actor(res),findId(req),'google',googleId(req.query.root),req.body?.confirmSvn));
  });
  router.get('/google/:id/open',async(req,res)=>{
    const {entry,browser,recheck}=await googleSession(req,res);
    if(!entry.root_id)throw new HttpError(409,'먼저 연결할 폴더를 선택하세요.');
    const url=await browser.open(selectedRoot(entry,req.query.root).id,googleId(req.query.item));
    await recheck();
    res.redirect(303,url);
  });

  router.get('/trash', async (req, res) => {
    const user = actor(res);
    res.set('Cache-Control', 'private, no-store');
    if (!configured) return res.json({items:[],nextOffset:null,partial:false});
    const offset = parse(z.coerce.number().int().min(0).max(100000), req.query.offset ?? 0, '페이지 위치를 확인하세요.');
    const pageSize = 20;
    const {rows} = await db.query<{connection_id:string; item_id:string; root_id:string; name:string; is_folder:boolean; trashed_at:Date}>(`
      SELECT p.id AS connection_id,t.item_id,t.root_id,t.name,t.is_folder,t.trashed_at
      FROM personal_drive_connection p
      JOIN user_acnt a ON a.acnt_idntfr=p.account_id
      CROSS JOIN LATERAL jsonb_to_recordset(p.recent_trash)
        AS t(item_id text,root_id text,name text,is_folder boolean,trashed_at timestamptz)
      WHERE p.account_id=$1 AND p.provider='onedrive' AND a.acnt_stts_cd='active'
        AND (p.root_id=t.root_id OR p.additional_roots @> jsonb_build_array(jsonb_build_object('id',t.root_id)))
        AND t.trashed_at>now()-interval '30 days'
      ORDER BY t.trashed_at DESC,p.id,t.item_id LIMIT $2 OFFSET $3`, [user.id,pageSize+1,offset]);
    const tokens = new Map<string, Promise<Connection & {access:string}>>();
    const reads = limitProviderReads(5);
    const signal = AbortSignal.timeout(12000);
    let partial = false;
    const confirmed = await Promise.all(rows.slice(0,pageSize).map(row => reads.run(async () => {
      try {
        let token = tokens.get(row.connection_id);
        if (!token) {
          token = connection(user,row.connection_id).then(async entry=>({...entry,access:await validToken(entry)}));
          tokens.set(row.connection_id,token);
        }
        const entry = await token;
        const root = selectedRoot(entry,row.root_id);
        if (!await graph.isInRecycleBin(entry.access,row.item_id,signal)) return null;
        return {id:row.connection_id+':'+row.item_id,name:row.name,folder:row.is_folder,rootName:root.name,trashedAt:row.trashed_at};
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) partial = true;
        return null;
      }
    })));
    res.json({
      items:confirmed.filter(item=>item !== null),
      nextOffset:rows.length > pageSize ? offset + pageSize : null,
      partial,
    });
  });

  router.get('/search', async (req, res) => {
    const question = parse(z.string().trim().min(1).max(200), req.query.q, '검색어를 확인하세요.');
    const nameQuery = foldedName(question);
    const user = actor(res);
    const [registered, uploads] = await Promise.all([connections(user), recentPersonalUploadMatches(db, user.id, nameQuery)]);
    const scopedConnection=req.query.connection===undefined?undefined:parse(connectionId,req.query.connection,'연결을 확인하세요.');
    const scopedRoot=scopedConnection?itemId(req.query.root):undefined;
    const personal = registered.filter(entry => entry.provider==='onedrive' && entry.root_id !== null && (!scopedConnection || entry.id===scopedConnection));
    if(scopedConnection && !personal.length)throw new HttpError(404,'연결을 찾을 수 없습니다.');
    const failures: { source: string; reason: string }[] = [];
    const streaming = req.query.stream === '1';
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    if (streaming) {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store, no-transform' });
      res.flushHeaders();
    }
    const emit = (results: PersonalMatch[], done = false) => {
      if (!streaming || res.destroyed || res.writableEnded || (!done && !results.length)) return;
      res.write('data: ' + JSON.stringify({ results, failures: done ? failures : [], done }) + '\n\n');
    };
    const streamedPersonal = new Set<string>();
    const reads = limitProviderReads(6);
    const team = !scopedConnection && user.space_id
      ? searchFiles(db, user.space_id, question, 20).then((hits) => hits.map((hit) => ({
          id: hit.id as string, name: hit.name as string, location: (hit.location as string[]) ?? [],
          href: '/api/files/' + hit.id, source: (hit.location as string[] | undefined)?.[0] ?? 'Cibo Drive',
        }))).catch(() => { failures.push({ source: 'Cibo Drive', reason: '팀 저장소를 검색하지 못했습니다.' }); return []; })
      : Promise.resolve([]);
    const teamResults = team.then(results => { emit(results); return results; });
    const matches = await Promise.all(personal.map(async (entry) => {
      const roots = scopedRoot?[selectedRoot(entry,scopedRoot)]:selectedFolders(entry);
      const failureFor = (root: DriveRoot, partial: boolean) => failures.push({
        source: 'OneDrive · ' + root.name,
        reason: partial ? '일부 OneDrive 검색 결과만 확인했습니다.' : 'OneDrive를 검색하지 못했습니다. 연결 상태를 확인하세요.',
      });
      let token: string;
      try {
        token = await validToken(entry);
      } catch {
        roots.forEach(root => failureFor(root, false));
        return [];
      }
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(12000)]);
      const verify = scope(token, signal, id => reads.run(() => graph.get(token, id, signal)), true);
      const updatedParents: { root_id: string; item_id: string; parent_id: string }[] = [];
      const byRoot = await Promise.all(roots.map(async (root) => {
        const key = JSON.stringify([user.id, entry.id, root.id, sha256(nameQuery)]);
        const hints = recentSearchHints.get(key);
        const warm = hints && hints.until > Date.now() ? hints : undefined;
        let awaitingIndex = true;
        const prefetchCandidates = () => {
          if (warm && awaitingIndex) verify.prefetch(warm.candidates, reads.available);
        };
        const parentIds = new Set<string>();
        const recentUploads = uploads.filter(upload => upload.connection_id === entry.id && upload.root_id === root.id);
        const recordedParents = [...new Set(recentUploads.map(upload => upload.parent_id)
          .filter((id): id is string => id !== null && id !== root.id && providerId.safeParse(id).success))];
        const results = new Map<string, PersonalMatch>();
        const add = (item: OneDriveItem) => {
          const query = new URLSearchParams({ root: root.id, item: item.id });
          const hit = {
            ...(scopedConnection?publicItem(item):{}),
            id: item.id, name: item.name, location: [root.name], source: 'OneDrive · ' + root.name,
            href: '/api/personal-drives/' + entry.id + '/open?' + query,
          };
          results.set(item.id, hit);
          if (streaming) {
            const key = entry.id + '/' + item.id;
            if (!streamedPersonal.has(key)) {
              streamedPersonal.add(key);
              emit([hit]);
            }
          }
        };
        const check = async (id: string, upload?: (typeof recentUploads)[number]) => {
          try {
            const current = await verify(root.id, id);
            if (current.file && (!upload || foldedName(current.name).includes(nameQuery))) {
              add(current);
              if (upload) {
                if (current.parentId && current.parentId !== root.id) parentIds.add(current.parentId);
                if (current.parentId && current.parentId !== upload.parent_id)
                  updatedParents.push({ root_id: root.id, item_id: id, parent_id: current.parentId });
                prefetchCandidates();
              }
            }
            return false;
          } catch (error) {
            return !(error instanceof HttpError) || error.status !== 404;
          }
        };
        // Start the newest upload and its ancestry before older receipts can fill the read queue.
        const [latest, ...olderUploads] = recentUploads;
        const latestCheck = latest && check(latest.item_id, latest);
        const latestParent = recordedParents.filter(parent => parent === latest?.parent_id);
        const parents = [...new Set([...latestParent, ...(warm?.parents ?? []), ...recordedParents])];
        verify.prefetch(parents.slice(0, 2), reads.available);

        // One live page can supply metadata for many uploads into the same folder.
        // Missing entries still get an individual read, including files on later pages or moved since upload.
        const parentPages = new Map<string, Promise<void>>();
        for (const parent of recordedParents.filter(parent =>
          olderUploads.filter(upload => upload.parent_id === parent).length >= 3).slice(0, 2)) {
          if (!reads.available()) break;
          const listSignal = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
          parentPages.set(parent, reads.run(async () => {
            const { entries } = await graph.list(token, parent, undefined, listSignal);
            verify.rememberChildren(parent, entries);
          }).catch(() => {}));
        }
        const olderById = new Map(olderUploads.map(upload => [upload.item_id, upload]));
        const verifyAfterPage = (id: string, upload?: (typeof recentUploads)[number]) => {
          const parent = olderById.get(id)?.parent_id;
          const page = parent && parentPages.get(parent);
          return page ? page.then(() => check(id, upload)) : check(id, upload);
        };
        const recentSearch = Promise.all([latestCheck, ...olderUploads.map(upload => verifyAfterPage(upload.item_id, upload))]);
        const listSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const direct = graph.list(token, root.id, undefined, listSignal).then(({ entries }) => {
          for (const item of entries) {
            if (usable(item) && item.file && item.parentId === root.id && foldedName(item.name).includes(nameQuery)) add(item);
          }
        }).catch(() => {});
        let providerOrder: string[] = [];
        const indexed = graph.search(token, root.id, question, signal).then(async ({ entries }) => {
          awaitingIndex = false;
          providerOrder = entries.filter(hit => usable(hit) && hit.file).map(hit => hit.id);
          const checked = await Promise.all(providerOrder.map(id => verifyAfterPage(id)));
          return checked.some(Boolean);
        }).catch(() => {
          awaitingIndex = false;
          return true;
        });
        if (warm) {
          queueMicrotask(prefetchCandidates);
          void recentSearch.then(prefetchCandidates);
        }
        const [, recentChecks, indexFailed] = await Promise.all([direct, recentSearch, indexed]);
        if (!signal.aborted) {
          const parents = [...parentIds].slice(0, 2);
          const candidates = [...new Set(providerOrder)].filter(id => !parents.includes(id)).slice(0, 4 - parents.length);
          recentSearchHints.delete(key);
          if (parents.length || candidates.length) {
            if (recentSearchHints.size >= 128)
              recentSearchHints.delete(recentSearchHints.keys().next().value!);
            recentSearchHints.set(key, { parents, candidates, until: Date.now() + 60_000 });
          }
        }
        if (indexFailed || recentChecks.some(Boolean)) failureFor(root, results.size > 0);
        const ranked = new Set(providerOrder);
        return [
          ...[...results.values()].filter(hit => !ranked.has(hit.id)),
          ...[...ranked].flatMap(id => {
            const hit = results.get(id);
            return hit ? [hit] : [];
          }),
        ];
      }));
      if (updatedParents.length && !signal.aborted) {
        await rememberVerifiedUploadParents(db, entry.id, user.id, updatedParents).catch(() => {
          console.warn('OneDrive upload parent lookup metadata could not be updated');
        });
      }
      const unique = new Map<string, PersonalMatch>();
      for (const hit of byRoot.flat()) {
        if (!unique.has(hit.id)) unique.set(hit.id, hit);
      }
      return [...unique.values()];
    }));
    const results = [...await teamResults, ...matches.flat()];
    if (streaming) {
      emit(results, true);
      res.end();
    } else res.json({ results, failures });
  });

  async function connectedFolderAncestors(user: Actor, current: Connection, anchor: string, token: string, signal: AbortSignal, tx?: PoolClient) {
    const protectedIds = new Set([anchor]);
    const roots = [current, ...(await connections(user, tx)).filter(entry=>entry.provider==='onedrive' && entry.id !== current.id)]
      .flatMap(entry=> selectedFolders(entry).map(root=>({id:root.id, current:entry.id === current.id})));
    for (const root of roots) {
      let id: string | null = root.id;
      const path = new Set<string>();
      while (id && !protectedIds.has(id)) {
        if (path.size >= 64 || path.has(id))
          throw new HttpError(409, '연결된 OneDrive 폴더의 경로를 확인할 수 없습니다.');
        // An account can have connections to different Microsoft drives.
        const item: OneDriveItem | null = await graph.get(token, id, signal).catch(error => {
          if (!root.current && path.size === 0 && error instanceof HttpError &&
              (error.status === 404 || error.status === 403)) return null;
          throw error;
        });
        if (!item) break;
        if (!item.folder || item.remote || item.id !== id)
          throw new HttpError(409, '연결된 OneDrive 폴더의 경로를 확인할 수 없습니다.');
        path.add(id);
        id = item.parentId;
      }
      for (const ancestor of path) protectedIds.add(ancestor);
    }
    return protectedIds;
  }

  router.get('/:id/folder', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const selecting = req.query.select === '1';
    const anchor = selecting ? (await graph.get(token, null, signal)).id : selectedRoot(entry, req.query.root).id;
    const id = req.query.folder === undefined ? anchor : itemId(req.query.folder);
    const position = await scope(token, signal)(anchor, id);
    if (!position.folder) throw new HttpError(404, 'OneDrive 폴더를 찾을 수 없습니다.');
    const cursor = parse(z.string().min(1).max(2048).optional(), req.query.cursor, '페이지 위치를 확인하세요.');
    await folderResponse(req,res,async authorized=>{
    if(!selecting)authorized();
    const listed = await graph.list(token, id, cursor, signal);
    const entries = listed.entries.filter(item => usable(item) && item.parentId === id && (!selecting || item.folder));
    const protectedIds = !selecting && entries.some(item => item.folder && trashVersion(item))
      ? await connectedFolderAncestors(actor(res), entry, anchor, token, signal).catch(() => null)
      : null;
    const published=entries.map(item=>publicItem(item));
    if(!selecting)await attachLabelIds(db,actor(res).space_id,published,entry.id);
    return {
      current: publicItem(position), parentId: position.id === anchor ? null : position.parentId,
      entries: entries.map((item,index) => ({
        ...published[index],
        trashVersion: !selecting && item.parentDriveId &&
          (!position.parentDriveId || position.parentDriveId === item.parentDriveId) &&
          (item.folder ? protectedIds && !protectedIds.has(item.id) : item.file) ? trashVersion(item) : null,
      })),
      cursor: listed.cursor,
    };
    });
  });

  router.post('/:id/root', async (req, res) => {
    const user = actor(res);
    const entry = await connection(user, findId(req));
    const token = await validToken(entry);
    const signal = AbortSignal.timeout(12000);
    const root = await graph.get(token, null, signal);
    const chosen = await scope(token, signal)(root.id, itemId(req.body?.folder));
    if (!chosen.folder) throw new HttpError(400, '연결할 폴더를 선택하세요.');
    res.json(await saveRoot(user,entry,{id:chosen.id,name:chosen.name},req.body?.replace,req.body?.add===true));
  });

  router.delete('/:id/root', async (req, res) => {
    res.json(await detachRoot(actor(res),findId(req),'onedrive',itemId(req.query.root)));
  });

  async function openedItem(req: Request, res: Response, requireWrite = false) {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validToken(entry, requireWrite);
    const signal = AbortSignal.timeout(12000);
    const item = await scope(token, signal)(root.id, itemId(req.query.item));
    return { item, token, signal, rootId:root.id };
  }

  async function openedFile(req: Request, res: Response) {
    const opened = await openedItem(req, res);
    if (!opened.item.file) throw new HttpError(404, 'OneDrive 파일을 찾을 수 없습니다.');
    return opened;
  }

  async function isOnPersonalDrive(token: string, item: OneDriveItem, signal: AbortSignal) {
    if (!item.parentDriveId && !item.folder) return false;
    const driveId = await graph.personalDriveId(token, signal);
    if (!driveId) return false;
    if (item.parentDriveId) return item.parentDriveId === driveId;
    return item.id === (await graph.get(token, null, signal)).id;
  }

  router.get('/:id/permissions', async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validDriveToken(entry);
    const signal = AbortSignal.timeout(12000);
    const item = await scope(token.access, signal)(root.id, root.id);
    const writable = hasWriteScope(token) && await isOnPersonalDrive(token.access, item, signal);
    res.set('Cache-Control', 'private, no-store').json({canRead:true, canCreateFiles:writable, canCreateFolders:writable, canTrashFiles:writable,canEditFiles:writable});
  });

  router.post('/:id/folders', async (req, res) => {
    const user = actor(res);
    const entry = await connection(user, findId(req));
    const root = selectedRoot(entry, req.query.root);
    const token = await validToken(entry, true);
    const signal = AbortSignal.timeout(12000);
    const parent = await scope(token, signal)(root.id, itemId(req.body?.parent));
    if (!parent.folder || !await isOnPersonalDrive(token, parent, signal))
      throw new HttpError(403, 'OneDrive 폴더 생성 권한을 확인할 수 없습니다.');
    const created = await transaction(db, async tx => {
      const current = await connection(user, entry.id, tx);
      selectedRoot(current, root.id);
      return graph.createFolder(token, parent.id, req.body?.name, signal);
    });
    res.status(201).json(publicItem(created));
  });

  async function trashItem(req: Request, res: Response, folder: boolean) {
    const {item, token, signal, rootId} = await openedItem(req, res, true);
    if (folder ? !item.folder : !item.file || item.folder)
      throw new HttpError(404, 'OneDrive 항목을 찾을 수 없습니다.');
    const version = trashVersion(item);
    if (!version || !await isOnPersonalDrive(token, item, signal))
      throw new HttpError(403, '이 OneDrive 항목의 휴지통 이동 권한을 확인할 수 없습니다.');
    if (req.get('If-Match') !== version)
      throw new HttpError(409, 'OneDrive 항목이 변경됐습니다. 다시 선택하세요.');
    const user = actor(res);
    await transaction(db, async tx => {
      if (folder) await lockConnectedFolders(user.id, tx);
      const current = await connection(user, findId(req), tx);
      selectedRoot(current, rootId);
      if (folder) {
        if ((await connectedFolderAncestors(user, current, rootId, token, signal, tx)).has(item.id))
          throw new HttpError(409, '연결된 폴더와 그 상위 폴더는 휴지통으로 이동할 수 없습니다.');
        if (!item.contentVersion) {
          const children = await graph.list(token, item.id, undefined, signal);
          if (children.entries.length || children.cursor)
            throw new HttpError(409, '폴더 내용이 변경됐습니다. 다시 선택하세요.');
        }
      }
      await tx.query(`UPDATE personal_drive_connection AS p
        SET recent_trash=jsonb_build_array(jsonb_build_object(
          'item_id',$2::text,'root_id',$3::text,'name',$4::text,'is_folder',$5::boolean,'trashed_at',now()
        )) || COALESCE((
          SELECT jsonb_agg(t.record ORDER BY t.position)
          FROM jsonb_array_elements(p.recent_trash) WITH ORDINALITY AS t(record,position)
          WHERE t.record->>'item_id'<>$2 AND (t.record->>'trashed_at')::timestamptz>now()-interval '30 days'
        ), '[]'::jsonb)
        WHERE p.id=$1`, [current.id,item.id,rootId,item.name,folder]);
      await graph.trashItem(token, item.id, version, signal);
    });
    res.sendStatus(204);
  }

  router.delete('/:id/file', (req, res) => trashItem(req, res, false));
  router.delete('/:id/folder', (req, res) => trashItem(req, res, true));

  router.get('/:id/open', async (req, res) => {
    const { item } = await openedFile(req, res);
    const link = safeOneDriveUrl(item.webUrl);
    if (!link) throw new HttpError(404, 'OneDrive에서 원문을 열 수 없습니다.');
    res.set('Referrer-Policy', 'no-referrer').redirect(303, link);
  });

  async function sendPreview(response: globalThis.Response, res: Response, type: string, limit: number) {
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(413, '미리보기의 크기 제한을 초과했습니다.');
    }
    let received = 0;
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > limit) callback(new Error('OneDrive preview size limit exceeded'));
        else callback(null, chunk);
      },
    });
    res.set({
      'Content-Type': type, 'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'self'",
    });
    await pipeline(response.body!, sizeLimit, res);
  }

  router.post('/:id/file-change',async(req,res)=>{
    const {item,token,rootId,signal}=await openedItem(req,res,true);
    if(!item.file || !await isOnPersonalDrive(token,item,signal))throw new HttpError(403,'이 파일을 변경할 수 없습니다.');
    const version=trashVersion(item);
    if(!version || req.get('If-Match')!==version)throw new HttpError(409,'파일이 변경됐습니다. 다시 선택하세요.');
    const change=parse(z.union([z.object({name:z.string()}).strict(),z.object({parent:providerId}).strict()]),req.body,'파일 이름 또는 대상 폴더를 확인하세요.');
    let patch:{name:string}|{parentReference:{id:string}};
    if('name' in change){
      const name=nameOf(change.name);
      if(/["*:<>?|]/.test(name)||name.endsWith('.'))throw new HttpError(400,'OneDrive에 사용할 수 있는 파일 이름을 입력하세요.');
      patch={name};
    }else{
      const dest=await scope(token,signal)(rootId,change.parent);
      if(!dest.folder || !await isOnPersonalDrive(token,dest,signal))throw new HttpError(403,'이 폴더로 이동할 수 없습니다.');
      patch={parentReference:{id:dest.id}};
    }
    await transaction(db,async tx=>{
      const current=await connection(actor(res),findId(req),tx);
      selectedRoot(current,rootId);
      await graph.changeFile(token,item.id,version,patch,signal);
    });
    res.sendStatus(204);
  });

  router.get('/:id/download', async (req,res)=>{
    const {item,token}=await openedFile(req,res);
    const disconnected=new AbortController();
    res.once('close',()=>disconnected.abort());
    const signal=AbortSignal.any([disconnected.signal,AbortSignal.timeout(10*60*1000)]);
    const response=await graph.content(token,item.id,signal);
    res.attachment(item.name).set({'Content-Type':'application/octet-stream','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    await pipeline(response.body!,res);
  });

  router.get('/:id/thumbnail', async (req, res) => {
    const { item, token, signal } = await openedFile(req, res);
    const response = await graph.thumbnail(token, item.id, req.query.size === 'medium', signal);
    await sendPreview(response, res, response.headers.get('content-type')!, 1024 ** 2);
  });

  router.get('/:id/preview', async (req, res) => {
    const { item, token, signal } = await openedFile(req, res);
    if (!oneDrivePreviewType(item.mimeType) || item.size === null || item.size > oneDrivePreviewLimit)
      throw new HttpError(415, '이 파일은 OneDrive에서 원문을 열어보세요.');
    const response = await graph.content(token, item.id, signal);
    const type = response.headers.get('content-type')?.split(';')[0];
    if (type && type !== 'application/octet-stream' && type !== item.mimeType) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(415, 'OneDrive 미리보기 파일 형식을 확인할 수 없습니다.');
    }
    await sendPreview(response, res, item.mimeType!, oneDrivePreviewLimit);
  });

  router.post('/:id/upload', express.raw({ type: 'application/octet-stream', limit: uploadLimit }), async (req, res) => {
    const entry = await connection(actor(res), findId(req));
    const root = selectedRoot(entry, req.query.root);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, '업로드할 파일을 선택하세요.');
    const token = await validToken(entry,true);
    const folder = req.query.folder === undefined ? root.id : itemId(req.query.folder);
    const target = await scope(token, AbortSignal.timeout(12000))(root.id, folder);
    if (!target.folder) throw new HttpError(404, '업로드할 OneDrive 폴더를 찾을 수 없습니다.');
    const saved = await graph.upload(token, target.id, nameOf(req.query.name), req.body, AbortSignal.timeout(60000));
    const immediatelySearchable = await rememberPersonalUpload(db, entry.id, entry.account_id, root.id, target.id, saved)
      .catch(() => {
        console.warn('OneDrive upload succeeded but immediate search metadata could not be saved');
        return false;
      });
    res.status(201).json({ ...publicItem(saved), immediatelySearchable });
  });

  router.delete('/:id', async (req, res) => {
    const deleted = await db.query('DELETE FROM personal_drive_connection WHERE id=$1 AND account_id=$2', [
      findId(req), actor(res).id,
    ]);
    if (!deleted.rowCount) throw new HttpError(404, '개인 드라이브 연결을 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  async function labelTrail(account:string,drive:string,root:string,id:string,provider:'google'|'onedrive'|'mybox',children?:string[]){
    if(provider==='mybox')return box.labelTrail(account,drive,root,id,children);
    const entry=await connection({id:account},drive,undefined,provider);
    selectedRoot(entry,root);
    const token=await validToken(entry);
    const signal=AbortSignal.timeout(children?90000:15000);
    let ids:string[];
    if(provider==='google'){
      const browser=google.browser(token,signal);
      ids=await browser.labelTrail(root,googleId(id));
      if(children){
        const wanted=new Set(children);
        let cursor:string|undefined;
        do{
          const page=await browser.folder(root,id,false,cursor);
          for(const item of page.entries)if(item.available!==false)wanted.delete(item.id);
          cursor=page.cursor??undefined;
        }while(cursor&&wanted.size);
        if(wanted.size)throw new HttpError(409,'선택 항목이 이동되었거나 접근할 수 없습니다.');
      }
    }else{
      ids=[];
      await scope(token,signal,async key=>{
        const item=await graph.get(token,key,signal);
        if(!item||item.id!==key)throw new HttpError(404,'연결 폴더에서 항목을 찾을 수 없습니다.');
        ids.unshift(item.id);
        return item;
      })(root,itemId(id));
      if(children){
        const wanted=new Set(children);
        let cursor:string|undefined;
        do{
          const page=await graph.list(token,id,cursor,signal);
          for(const item of page.entries)if(usable(item)&&item.parentId===id)wanted.delete(item.id);
          cursor=page.cursor??undefined;
        }while(cursor&&wanted.size);
        if(wanted.size)throw new HttpError(409,'선택 항목이 이동되었거나 접근할 수 없습니다.');
      }
    }
    selectedRoot(await connection({id:account},drive,undefined,provider),root);
    return ids;
  }
  return { callback, router, labelTrail, review:{...review,history,workbook,commits:proposals} };
}
