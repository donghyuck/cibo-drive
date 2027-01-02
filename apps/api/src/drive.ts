import {rustReads} from './rust-reads.js';
import { measure, withUpload } from './transfer.js';
import { inviteRoutes } from './member-auto-approval.js';
import { rootScopedPool, withRootAccess, requireEntryRootPermission } from './root-access.js';
import {transfers} from './mybox-transfer.js';
import {outbox,smtpEndpoint,type Transport} from './mail-outbox.js';
import { modelSettings } from './model-settings.js';
import {repositoryImport} from './repository-import.js';
import {gitlabRoutes} from './gitlab.js';
import {driveLabels,attachLabelIds} from './drive-labels.js';
import { aiJobs } from './ai-jobs.js';
import { aiFolderRoutes } from './ai-folders.js';
import { consumeDownload } from './mcp-download.js';
import {svnPush} from './svn-push.js';
import {svnFolderPull} from './svn-folder-pull.js';
import {addFolderSvnSummaries} from './folder-svn-summary.js';
import { documentNotes } from './document-notes.js';
import { googleProfilePicture } from './google-profile-image.js';
import { personalMail } from './personal-mail.js';
import { personalSvn } from './personal-svn.js';
import { teamShares } from './team-shares.js';
import { compareDocuments } from './compare-documents.js';
import { embeddingKeyAdmin } from './embedding-key.js';
import { storageAdmin, storageRoots } from './storage-admin.js';
import type { storageTarget } from '../../../scripts/recovery/storage.mjs';
import { storageFor, storageOwnedBy, objectIdentity, type StorageSettings } from './object-storage.js';
import {maxUploadMiB,uploadLimit} from './upload-policy.js';
import { purgeRoutes } from './trash-purge.js';
import { backupAdmin } from './backup-admin.js';
import {listFileVersions} from './file-versions.js';
import {restoreFileVersion} from './drive-create.js';
import {createEntry,fileName} from './drive-create.js';
import {uploadEndpoint} from './mcp-write.js';
import { indexOperations } from './index-operations.js';
import { personalDriveRoutes } from './personal-drives.js';
import { oauthProtocolRoutes, oauthConsentRoutes } from './mcp-oauth.js';
import { HttpError, lockSpace, nameOf, transaction } from './drive-db.js';
import { bibliographyCandidates, catalogRefreshStatus, requestCatalogRefresh, fileInfo, recentFileStates, listFolder, folder, readText, bookContents, tree } from './drive-reads.js';
import { searchPassages, previewLink } from './evidence-search.js';
import { mcpEndpoint, tokenRoutes } from './user-mcp.js';
import { catalogType, currentCatalog, parseDocumentFilters } from './document-catalog.js';
import { listCatalogTypes, saveCatalogType } from './catalog-types.js';
import { z } from 'zod';
import { entryRoutes } from './entry-routes.js';
import express, { type Request } from 'express';
import pg from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { OAuth2Client } from 'google-auth-library';
import {
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { PreviewCache, byteRange, readSlice } from './preview-cache.js';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

import type { EmbeddingProvider } from './embeddings.js';

class StorageReadError extends HttpError {
  constructor(storageName: string) {
    super(502, `'${storageName}' 저장소에서 원본을 읽을 수 없습니다.`);
  }
}

export interface Identity {
  picture?: string;
  subject: string;
  email: string;
}
export interface Settings extends StorageSettings {
  db: pg.Pool;
  embeddings?: EmbeddingProvider;
  origin: string;
  clientId: string;
  masterSubject: string;
  backupDirectory?: string;
  serverEnv?: NodeJS.ProcessEnv;
  makeStorageTarget?: typeof storageTarget;
  mailTransport?: Transport;
  gitlabRead?: typeof import('./gitlab.js').gitlabRead;
  personalDriveFetch?: typeof fetch;
  personalSvnRemote?: typeof import('./svn-commit.js').svnRemote;
  personalSvnSource?: typeof import('./svn-pull-source.js').svnPullSource;
  personalSvnDirectories?: typeof import('./svn-directories.js').listSvnDirectories;
  verify: (credential: string) => Promise<Identity>;
}
export function googleVerifier(clientId: string) {
  const google = new OAuth2Client();
  return async (credential: string): Promise<Identity> => {
    const ticket = await google.verifyIdToken({
      idToken: credential,
      audience: clientId,
    });
    const claims = ticket.getPayload();
    if (!claims?.sub || !claims.email_verified || !claims.email)
      throw new Error('Invalid identity');
    return { subject: claims.sub, email: claims.email, picture: claims.picture };
  };
}

const cookieName = 'cibo_session';
function digest(req: Request) {
  const token =
    (req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1) ?? '';
  return hash(token);
}
function hash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}
const closedIssuer='urn:cibo:closed';

async function disconnectAccount(c:pg.PoolClient,id:string){
  for(const sql of [
    'DELETE FROM lgn_ssn WHERE acnt_idntfr=$1',
    'DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1',
    'DELETE FROM personal_drive_oauth WHERE account_id=$1',
    'DELETE FROM team_invite WHERE issuer=$1 OR recipient=$1',
    'UPDATE ai_folder_policy SET chatgpt_reader=NULL WHERE chatgpt_reader=$1',
    'DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1',
  ]) await c.query(sql,[id]);
}

async function purgeAccount(c:pg.PoolClient,id:string){
  await disconnectAccount(c,id);
  for(const table of ['personal_drive_connection','personal_mail_connection','personal_svn_connection','gitlab_connection']){
    await c.query('DELETE FROM '+table+' WHERE account_id=$1',[id]);
  }
  // Keep a pseudonymous reference only when team history requires it.
  await c.query('SAVEPOINT remove_account');
  try{
    await c.query('DELETE FROM user_acnt WHERE acnt_idntfr=$1',[id]);
  }catch(error){
    if((error as {code?:string}).code!=='23503')throw error;
    await c.query('ROLLBACK TO SAVEPOINT remove_account');
    await c.query(`UPDATE user_acnt SET oidc_issuer=$2,oidc_subject=gen_random_uuid()::text,
      user_eml_addr='deleted-'||gen_random_uuid()::text||'@example.invalid',prfl_img_url=NULL,
      acnt_stts_cd='suspended',role_cd='viewer',onboarding_seen_at=NULL,withdraw_until=NULL WHERE acnt_idntfr=$1`,[id,closedIssuer]);
  }
  await c.query('RELEASE SAVEPOINT remove_account');
}

async function expireAccounts(db:pg.Pool){
  await transaction(db,async c=>{
    const due=await c.query(`SELECT acnt_idntfr FROM user_acnt WHERE withdraw_until<=now()
      AND acnt_stts_cd='suspended' AND role_cd<>'admin' ORDER BY withdraw_until LIMIT 20 FOR UPDATE SKIP LOCKED`);
    for(const row of due.rows)await purgeAccount(c,row.acnt_idntfr);
  });
}

export function driveRouter(runtime: Settings) {
  // Scope database queries to this router while keeping live model changes shared.
  const settings: Settings = {
    ...runtime, db: rootScopedPool(runtime.db),
    get embeddings() { return runtime.embeddings; },
    set embeddings(value) { runtime.embeddings = value; },
  };
  const { db, origin, masterSubject, clientId } = settings;
  const router = express.Router();
  const sweep=setInterval(()=>void expireAccounts(runtime.db).catch(()=>console.error('Account expiry cleanup failed')),15*60_000);
  sweep.unref();

  const accessListeners = new Map<string, Set<express.Response>>();
  const personal = personalDriveRoutes(settings, digest);
  router.use('/oauth', oauthProtocolRoutes(settings));
  router.get('/mcp-downloads', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.method !== 'GET') return res.set('Allow', 'GET').sendStatus(405);
    if (req.headers.origin !== undefined && req.headers.origin !== origin) return res.sendStatus(403);
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    if (!match) return res.sendStatus(401);
    const file = await consumeDownload(settings, match[1]);
    const stream = await original(file);
    res.attachment(file.name).type('application/octet-stream').set('X-Content-Type-Options', 'nosniff');
    await pipeline(stream, res);
  });
  router.use('/mybox-transfer',transfers(settings).router);
  router.use('/mcp-uploads',uploadEndpoint(settings));
  router.use('/mcp', mcpEndpoint(settings, personal.review));
  router.use('/knowledge-mcp', mcpEndpoint(settings, personal.review, true));
  const cookie = {
    httpOnly: true,
    secure: origin.startsWith('https:'),
    sameSite: 'strict' as const,
    path: '/api',
  };
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin)
      return res.sendStatus(403);
    next();
  });
  router.use('/svn-folder-sync/:id/apply',express.json({limit:'80kb'}));
  router.use(['/personal-drives/google/:id/svn/:binding/apply','/personal-drives/google/:id/svn/:binding/ignore'],express.json({limit:'768kb'}));
  router.use('/mail-drafts', express.json({limit:'256kb'}));
  router.use(express.json({ limit: '16kb' }));
  const shares = teamShares(db,original);
  router.use('/shared', shares.guest);
  const nativeRead = rustReads(origin,clientId);
  router.get('/config', nativeRead);
  router.get('/config', (_req, res) => res.json({ clientId }));
  router.post('/login', async (req, res) => {
    if (!clientId) throw new HttpError(503, 'Google 로그인 설정이 필요합니다.');
    if (typeof req.body?.credential !== 'string')
      throw new HttpError(400, '인증 정보가 필요합니다.');
    const identity = await settings.verify(req.body.credential).catch(() => {
      throw new HttpError(401, 'Google 인증에 실패했습니다.');
    });
    const master = Boolean(masterSubject) && identity.subject === masterSubject;
    const picture = googleProfilePicture(identity.picture);
    const token = randomBytes(32).toString('hex');
    const recovery=await transaction(db, async (client) => {
      const {rows:[prior]}=await client.query(`SELECT acnt_idntfr AS id,withdraw_until,withdraw_until<=clock_timestamp() AS expired
        FROM user_acnt WHERE oidc_issuer='https://accounts.google.com' AND oidc_subject=$1 FOR UPDATE`,[identity.subject]);
      if(prior?.withdraw_until){
        if(prior.expired){
          if(req.body.restoreId) throw new HttpError(409,'복구 기간이 지났습니다. 다시 로그인하세요.');
          await purgeAccount(client,prior.id);
        }else{
          if(req.body.restoreId!==prior.id)return {restoreId:prior.id,until:prior.withdraw_until};
          const restored=await client.query(`UPDATE user_acnt SET withdraw_until=NULL,acnt_stts_cd='active',role_cd='viewer'
            WHERE acnt_idntfr=$1 AND withdraw_until>clock_timestamp() AND acnt_stts_cd='suspended'`,[prior.id]);
          if(!restored.rowCount)throw new HttpError(409,'복구 기간을 확인하세요.');
        }
      }else if(req.body.restoreId)throw new HttpError(409,'계정 상태가 변경되었습니다. 다시 로그인하세요.');
      const created = await client.query(
        `INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd,prfl_img_url,onboarding_seen_at)
         VALUES ('https://accounts.google.com',$1,$2,$3,$4,$5,CASE WHEN $4::text='admin' THEN now() ELSE NULL END)
         ON CONFLICT(oidc_issuer,oidc_subject) DO NOTHING RETURNING acnt_idntfr AS id`,
        [identity.subject,identity.email,'active',master?'admin':'viewer',picture],
      );
      const account=created.rowCount ? created : await client.query(
        `UPDATE user_acnt SET user_eml_addr=$2,prfl_img_url=$3,
         acnt_stts_cd=CASE WHEN $4 THEN 'active' ELSE acnt_stts_cd END,
         role_cd=CASE WHEN $4 THEN 'admin' ELSE role_cd END
         WHERE oidc_issuer='https://accounts.google.com' AND oidc_subject=$1 RETURNING acnt_idntfr AS id`,
        [identity.subject,identity.email,picture,master],
      );

      await client.query(
        `INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,prfl_img_url,active_space_idntfr)
         VALUES ($1,$2,now()+interval '8 hours',$3,
           (SELECT doc_space_idntfr FROM doc_space_acs_authrt WHERE acnt_idntfr=$2 AND default_yn))`,
        [hash(token), account.rows[0].id, picture],
      );
    });
    if(recovery)return res.json(recovery);
    res
      .cookie(cookieName, token, { ...cookie, maxAge: 8 * 3600_000 })
      .sendStatus(204);
  });
  router.post('/logout', async (req, res) => {
    await db.query('DELETE FROM lgn_ssn WHERE ssn_tkn_sha256=$1', [
      digest(req),
    ]);
    res.clearCookie(cookieName, cookie).sendStatus(204);
  });
  router.use('/personal-drives/callback', personal.callback);
  router.use(async (req, res, next) => {
    const { rows } = await db.query(
      `WITH pinned AS (
        UPDATE lgn_ssn s SET active_space_idntfr=m.doc_space_idntfr
        FROM doc_space_acs_authrt m
        WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND s.active_space_idntfr IS NULL
          AND s.acnt_idntfr=m.acnt_idntfr AND m.default_yn
        RETURNING s.active_space_idntfr
      )
      SELECT a.acnt_idntfr AS id,a.user_eml_addr AS email,a.acnt_stts_cd AS status,
        coalesce(m.team_role_cd,a.role_cd) AS role,a.role_cd AS service_role,a.oidc_subject AS subject,
        s.prfl_img_url AS picture,m.doc_space_idntfr AS space_id,m.trash_purge_yn AS purge,m.root_acl_enabled,(a.onboarding_seen_at IS NULL) AS onboarding_pending
      FROM user_acnt a JOIN lgn_ssn s ON s.acnt_idntfr=a.acnt_idntfr
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr
        AND m.doc_space_idntfr=coalesce((SELECT active_space_idntfr FROM pinned),s.active_space_idntfr)
      WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now()`,
      [digest(req)],
    );
    if (!rows.length) throw new HttpError(401, '로그인이 필요합니다.');
    const expectedTeam = req.get('X-Cibo-Team');
    if (expectedTeam !== undefined && expectedTeam !== String(rows[0].space_id ?? 0))
      throw new HttpError(403, '현재 팀이 변경됐거나 접근 권한이 없습니다. 화면을 새로고침하세요.');
    res.locals.user = rows[0];
    if (req.path.startsWith('/admin/') && !req.path.startsWith('/admin/catalog/')) return next();
    if(req.path==='/me/withdraw')return next();
    return withRootAccess(rows[0], next);
  });
  router.use('/team-invites',inviteRoutes(db,false));
  router.use('/oauth', oauthConsentRoutes(settings));
  router.use('/personal-drives', personal.router);
  router.use('/mail-drafts',outbox(settings).router);
  router.get('/personal-mail/sending',(_req,res)=>res.json({naver:true,bizbee:!!smtpEndpoint('bizbee',settings.serverEnv??process.env)}));
  router.use('/personal-mail', personalMail(settings).router);
  router.use('/svn-folder-sync',svnFolderPull(settings,digest));
  router.use('/personal-svn', personalSvn(settings,settings.personalSvnDirectories));
  router.use('/gitlab',gitlabRoutes(settings));
  router.use('/mcp-tokens', tokenRoutes(db));
  // Invalidation only. The browser always fetches current permissions via /me.
  router.get('/me/access-events', (_req, res) => {
    const user = res.locals.user;
    if (user.status !== 'active' || !user.space_id) return res.sendStatus(204);
    const listeners = accessListeners.get(user.id) ?? new Set<express.Response>();
    accessListeners.set(user.id, listeners);
    listeners.add(res);
    res.set({'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform'});
    res.write('retry: 2000\ndata: refresh\n\n');
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
    const renew = setTimeout(() => res.end(), 300000);
    res.once('close', () => {
      clearInterval(heartbeat);
      clearTimeout(renew);
      listeners.delete(res);
      if (!listeners.size) accessListeners.delete(user.id);
    });
  });
  router.get('/me', async (_req, res) => {
    const user = res.locals.user;
    const teams = user.status === 'active'
      ? (await db.query(
        `SELECT sp.doc_space_idntfr AS id,sp.doc_space_nm AS name
         FROM doc_space_acs_authrt m JOIN doc_space sp USING(doc_space_idntfr)
         WHERE m.acnt_idntfr=$1 ORDER BY m.default_yn DESC,sp.doc_space_idntfr`,
        [user.id],
      )).rows
      : [];
    res.set('Cache-Control', 'private, no-store').json({ ...user, teams });
  });
  router.post('/onboarding/seen',async (_req,res)=>{
    if(res.locals.user.status!=='active')throw new HttpError(403,'활성 계정이 필요합니다.');
    await db.query("UPDATE user_acnt SET onboarding_seen_at=coalesce(onboarding_seen_at,now()) WHERE acnt_idntfr=$1 AND acnt_stts_cd='active'",[res.locals.user.id]);
    res.sendStatus(204);
  });
  router.post('/teams/active', async (req, res) => {
    const space = req.body?.spaceId;
    if (!Number.isInteger(space) || space < 1 || space > 2147483647)
      throw new HttpError(400, '팀을 선택하세요.');
    const selected = await db.query(
      `UPDATE lgn_ssn s SET active_space_idntfr=m.doc_space_idntfr
       FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
       WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND m.acnt_idntfr=s.acnt_idntfr
         AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'`,
      [digest(req), space],
    );
    if (!selected.rowCount)
      throw new HttpError(403, '이 팀에 접근할 수 없습니다.');
    res.sendStatus(204);
  });
  router.use('/admin', (req, res, next) => {
    const u = res.locals.user;
    if (u.service_role !== 'admin' || u.status !== 'active')
      throw new HttpError(403, '관리 권한이 필요합니다.');
    next();
  });
  router.get(['/admin/storage','/team/storage','/admin/backup','/document-types','/storage-roots','/upload-policy','/keywords'],nativeRead);
  async function closeAccount(req:express.Request,res:express.Response,permanent:boolean){
    const actor=res.locals.user;
    const id=permanent?req.params.id:actor.id;
    if(!z.string().uuid().safeParse(id).success||req.body?.id!==id||req.body?.action!==(permanent?'delete':'withdraw')||
        (permanent&&actor.id===id)||(!permanent&&actor.status!=='active'))
      throw new HttpError(403,'대상 계정을 다시 확인하세요.');
    const result=await transaction(runtime.db,async c=>{
      const rows=await c.query(`SELECT acnt_idntfr AS id,oidc_subject,oidc_issuer,user_eml_addr,role_cd,acnt_stts_cd,withdraw_until
        FROM user_acnt WHERE acnt_idntfr IN ($1,$2) ORDER BY acnt_idntfr FOR UPDATE`,[id,actor.id]);
      const target=rows.rows.find(r=>r.id===id);
      const caller=rows.rows.find(r=>r.id===actor.id);
      if(!caller||caller.acnt_stts_cd!=='active'||(permanent&&caller.role_cd!=='admin')||
        !(await c.query('SELECT 1 FROM lgn_ssn WHERE ssn_tkn_sha256=$1 AND acnt_idntfr=$2 AND expry_dt>now()',[digest(req),actor.id])).rowCount)
        throw new HttpError(403,'다시 로그인하세요.');
      if(!target||target.oidc_issuer!=='https://accounts.google.com'||target.user_eml_addr!==req.body.email)
        throw new HttpError(409,'이메일과 대상 계정을 확인하세요.');
      if(target.oidc_subject===masterSubject||target.role_cd==='admin'||(await c.query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND team_role_cd='admin'",[id])).rowCount)
        throw new HttpError(409,'관리자 권한을 먼저 이관하세요. 마스터 계정은 삭제할 수 없습니다.');
      if(permanent){await purgeAccount(c,id);return {deleted:true}}
      await disconnectAccount(c,id);
      return (await c.query(`UPDATE user_acnt SET acnt_stts_cd='suspended',role_cd='viewer',
        withdraw_until=now()+interval '720 hours' WHERE acnt_idntfr=$1 RETURNING withdraw_until AS until`,[id])).rows[0];
    });
    for(const stream of accessListeners.get(id)??[])stream.end();
    if(!permanent)res.clearCookie(cookieName,cookie);
    res.json(result);
  }
  router.post('/me/withdraw',(req,res)=>closeAccount(req,res,false));
  router.post('/admin/accounts/:id/delete',(req,res)=>closeAccount(req,res,true));
  router.get('/document-types',async (_req,res) => {
    if (res.locals.user.status !== 'active' || (!res.locals.user.space_id && res.locals.user.service_role!=='admin')) throw new HttpError(403,'문서 공간 권한이 필요합니다.');
    const definitions = await listCatalogTypes(db);
    res.set('Cache-Control','private, no-store').json(res.locals.user.service_role==='admin'
      ? definitions : definitions.map(({terms:_terms,...type})=>type));
  });
  router.post('/admin/document-types',async (req,res) => {
    res.status(201).json(await saveCatalogType(db,req.body??{}));
  });
  router.post('/admin/document-types/:id',async (req,res) => {
    res.json(await saveCatalogType(db,req.body??{},req.params.id));
  });
  router.get('/admin/catalog/bibliography-candidates',async (req,res) => {
    const space = res.locals.user.space_id;
    if (!space) throw new HttpError(403,'문서 공간 권한이 필요합니다.');
    const parsed = z.object({
      format:z.enum(['epub','pdf']),
      limit:z.coerce.number().int().min(1).max(30).default(5),
    }).safeParse(req.query);
    if (!parsed.success) throw new HttpError(400,'EPUB 또는 PDF를 선택하고 문서 수를 1~30개로 지정하세요.');
    const {format,limit} = parsed.data;
    const candidates = await bibliographyCandidates(db,space,format,limit);
    res.set('Cache-Control','private, no-store').json({candidates});
  });
  router.post('/admin/catalog/reprocess',async (req,res) => {
    const space = res.locals.user.space_id;
    if (!space) throw new HttpError(403,'문서 공간 권한이 필요합니다.');
    const parsed = z.array(z.uuid()).min(1).max(30).safeParse(req.body?.fileIds);
    if (!parsed.success) throw new HttpError(400,'재처리할 문서를 1~30개 선택하세요.');
    const ids=[...new Set(parsed.data)];
    for (const id of ids) await requireEntryRootPermission(db,res.locals.user,id,'update');
    res.status(202).json(await requestCatalogRefresh(db,space,ids));
  });
  router.get('/admin/catalog/reprocess',async (req,res) => {
    const space = res.locals.user.space_id;
    if (!space) throw new HttpError(403,'문서 공간 권한이 필요합니다.');
    const raw = req.query.ids;
    const parsed = z.array(z.uuid()).min(1).max(30).safeParse(typeof raw==='string' ? raw.split(',') : []);
    if (!parsed.success) throw new HttpError(400,'재처리 상태를 확인할 문서를 1~30개 선택하세요.');
    res.set('Cache-Control','private, no-store').json(await catalogRefreshStatus(db,space,[...new Set(parsed.data)]));
  });
  router.post('/admin/upload-policy', async (req, res) => {
    const space = res.locals.user.space_id;
    if (!space) throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    const limit = req.body?.limitMiB;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxUploadMiB)
      throw new HttpError(
        400,
        `1~${maxUploadMiB} MiB 사이의 정수를 입력하세요.`,
      );
    await db.query(
      'UPDATE doc_space SET file_upld_lmt_mib=$1 WHERE doc_space_idntfr=$2',
      [limit, space],
    );
    res.json({ limitMiB: limit });
  });
  router.use('/admin/models',modelSettings(settings));
  router.use('/admin/embedding-key', embeddingKeyAdmin(db,settings.serverEnv ?? process.env));
  router.use('/admin/storage', storageAdmin(settings));
  router.use('/team/storage', storageAdmin(settings, (req, res) => {
    const user = res.locals.user;
    if (user.status !== 'active' || !user.space_id || user.role !== 'admin')
      throw new HttpError(403, '현재 팀의 저장소 관리 권한이 필요합니다.');
    const spaceId: number = user.space_id;
    return {
      spaceId,
      async lockMembership(tx) {
        const grant = await tx.query(
          `SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
           JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr
             AND m.doc_space_idntfr=s.active_space_idntfr
           WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND m.doc_space_idntfr=$2
             AND a.acnt_stts_cd='active' AND m.team_role_cd='admin'
           FOR SHARE OF s,a,m`,
          [digest(req), spaceId],
        );
        if (!grant.rowCount)
          throw new HttpError(403, '현재 팀의 저장소 관리 권한이 필요합니다.');
      },
    };
  }));
  router.use('/admin/backup', backupAdmin(settings.backupDirectory));
  router.use('/admin/indexing', indexOperations(settings));
  router.use('/team/indexing', indexOperations(settings, digest));
  router.use('/admin/team-invites',inviteRoutes(db,true));
  router.get('/admin/accounts/pending-count',async(_req,res)=>{
    const {rows:[row]}=await db.query("SELECT count(*)::int AS count FROM user_acnt WHERE acnt_stts_cd='pending'");
    res.json(row);
  });
  router.get('/admin/accounts', async (_req, res) => {
    const { rows } = await db.query(
      `SELECT a.acnt_idntfr AS id,user_eml_addr AS email,acnt_stts_cd AS status,role_cd AS role,
        m.doc_space_idntfr AS space_id,m.team_role_cd AS "teamRole",m.trash_purge_yn AS purge,oidc_subject=$1 AS master,a.withdraw_until AS "withdrawUntil",
        coalesce(m.root_acl_enabled,false) AS "rootAclEnabled",
        coalesce((SELECT jsonb_agg(jsonb_build_object('storageId',s.storage_id,'name',s.display_name,'provider',s.provider,
          'read',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_read,false) ELSE m.acnt_idntfr IS NOT NULL END,
          'create',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_create,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END,
          'update',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_update,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END,
          'delete',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_delete,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END
        ) ORDER BY s.storage_id) FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
          AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
          LEFT JOIN team_drive_permission p ON p.account_id=a.acnt_idntfr AND p.space_id=s.owner_space_idntfr AND p.storage_id=s.storage_id
          WHERE s.owner_space_idntfr=coalesce(m.doc_space_idntfr,1)), '[]'::jsonb) AS "drivePermissions",
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'spaceId',sp.doc_space_idntfr,'name',sp.doc_space_nm,'access',other.acnt_idntfr IS NOT NULL,
          'role',coalesce(other.team_role_cd,'viewer'),'purge',coalesce(other.trash_purge_yn,false),
          'rootAclEnabled',coalesce(other.root_acl_enabled,false),'drives',
          coalesce((SELECT jsonb_agg(jsonb_build_object('storageId',s.storage_id,'name',s.display_name,'provider',s.provider,
            'read',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_read,false) ELSE other.acnt_idntfr IS NOT NULL END,
            'create',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_create,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END,
            'update',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_update,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END,
            'delete',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_delete,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END
          ) ORDER BY s.storage_id) FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
            AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
            LEFT JOIN team_drive_permission p ON p.account_id=a.acnt_idntfr AND p.space_id=sp.doc_space_idntfr AND p.storage_id=s.storage_id
            WHERE s.owner_space_idntfr=sp.doc_space_idntfr),'[]'::jsonb)
        ) ORDER BY sp.doc_space_idntfr) FROM doc_space sp
          LEFT JOIN doc_space_acs_authrt other ON other.doc_space_idntfr=sp.doc_space_idntfr AND other.acnt_idntfr=a.acnt_idntfr
          WHERE sp.doc_space_idntfr<>coalesce(m.doc_space_idntfr,1)),'[]'::jsonb) AS "otherSpaces"
        FROM user_acnt a LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.default_yn WHERE a.oidc_issuer<>'urn:cibo:closed' ORDER BY user_eml_addr`,
      [masterSubject],
    );
    res.json(rows);
  });
  router.post('/admin/accounts/:id', async (req, res) => {
    const { status, role, access, purge, drivePermissions, teamRole:requestedTeamRole, additionalSpaces } = req.body ?? {};
    const driveSchema=z.array(z.object({storageId:z.number().int().positive(),read:z.boolean(),create:z.boolean(),update:z.boolean(),delete:z.boolean()}).strict().refine(g=>g.read||!(g.create||g.update||g.delete))).max(256)
      .refine(items=>new Set(items.map(g=>g.storageId)).size===items.length);
    const grants = driveSchema.optional().safeParse(drivePermissions);
    const other=z.array(z.object({spaceId:z.number().int().positive(),access:z.boolean(),role:z.enum(['viewer','editor','admin']),purge:z.boolean(),drivePermissions:driveSchema}).strict()
      .refine(space=>space.role!=='viewer'||!space.drivePermissions.some(g=>g.create||g.update||g.delete))).max(50)
      .refine(items=>new Set(items.map(s=>s.spaceId)).size===items.length).optional().safeParse(additionalSpaces);
    if(!other.success) throw new HttpError(400,'추가 팀 공간별 권한을 확인하세요.');
    if (!grants.success || (grants.data && new Set(grants.data.map(g=>g.storageId)).size!==grants.data.length))
      throw new HttpError(400,'팀 드라이브별 권한을 확인하세요.');
    if (
      !['active', 'pending', 'suspended'].includes(status) ||
      !['admin', 'editor', 'viewer'].includes(role) ||
      (requestedTeamRole!==undefined&&!['admin','editor','viewer'].includes(requestedTeamRole)) ||
      typeof access !== 'boolean' || (purge !== undefined && typeof purge !== 'boolean')
    )
      throw new HttpError(400, '계정 설정을 확인하세요.');
    await transaction(db, async (client) => {
      const {rows:[initial]}=await client.query('SELECT doc_space_idntfr AS space FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn',[req.params.id]);
      const team=initial?.space??1;
      if(other.data?.some(space=>space.spaceId===team)) throw new HttpError(400,'기본 팀 공간 권한을 중복 지정할 수 없습니다.');
      for(const spaceId of [team,...(other.data??[]).map(s=>s.spaceId)].sort((a,b)=>a-b)) await lockSpace(client,spaceId);
      const account = await client.query(
        "SELECT oidc_subject AS subject,acnt_stts_cd AS status FROM user_acnt WHERE acnt_idntfr=$1 AND withdraw_until IS NULL AND oidc_issuer<>'urn:cibo:closed' FOR UPDATE",
        [req.params.id],
      );
      if (!account.rowCount)
        throw new HttpError(404, '계정을 찾을 수 없습니다.');
      const {rows:[membership]}=await client.query(`SELECT m.doc_space_idntfr AS space,m.root_acl_enabled AS scoped,
        coalesce((SELECT bool_or(p.can_create OR p.can_update OR p.can_delete) FROM team_drive_permission p WHERE p.account_id=m.acnt_idntfr AND p.space_id=m.doc_space_idntfr),false) AS has_write
        FROM doc_space_acs_authrt m WHERE acnt_idntfr=$1 AND default_yn`,[req.params.id]);
      if ((membership?.space??1)!==team) throw new HttpError(409,'기본 팀이 변경됐습니다. 화면을 새로고침하세요.');
      if (
        account.rows[0].subject === masterSubject &&
        (status !== 'active' || role !== 'admin')
      )
        throw new HttpError(
          400,
          '마스터 관리자 계정은 활성 관리자여야 합니다.',
        );
      const explicit = grants.data ?? (!membership && account.rows[0].subject!==masterSubject ? [] : undefined);
      const hasScopedWrite = explicit ? explicit.some(g=>g.create||g.update||g.delete) : membership?.scoped ? membership.has_write : undefined;
      const teamRole = requestedTeamRole ?? (role==='admin' || hasScopedWrite===undefined ? role : hasScopedWrite?'editor':'viewer');
      if(teamRole==='viewer'&&hasScopedWrite) throw new HttpError(400,'조회자는 드라이브 쓰기 권한을 부여할 수 없습니다.');
      await client.query(
        'UPDATE user_acnt SET acnt_stts_cd=$1,role_cd=$2 WHERE acnt_idntfr=$3',
        [status, role, req.params.id],
      );
      if (access) {
        const previous = await client.query(
          `UPDATE doc_space_acs_authrt SET team_role_cd=$3,
             trash_purge_yn=CASE WHEN doc_space_idntfr=1 OR $4 THEN coalesce($2,trash_purge_yn) ELSE trash_purge_yn END
           WHERE acnt_idntfr=$1 AND default_yn`,
          [req.params.id, purge ?? null, teamRole, requestedTeamRole!==undefined],
        );
        if (!previous.rowCount) throw new HttpError(409,'팀 초대를 먼저 수락해야 합니다.');
        if (explicit) {
          for (const grant of explicit) {
            const active = await client.query(`SELECT 1 FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
              AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
              WHERE s.storage_id=$1 AND s.owner_space_idntfr=$2`,[grant.storageId,team]);
            if (!active.rowCount) throw new HttpError(400,'소속 팀의 활성 드라이브만 지정할 수 있습니다.');
          }
          await client.query('UPDATE doc_space_acs_authrt SET root_acl_enabled=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2',[req.params.id,team]);
          await client.query('DELETE FROM team_drive_permission WHERE account_id=$1 AND space_id=$2',[req.params.id,team]);
          for (const grant of explicit.filter(g=>g.read))
            await client.query(`INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete)
              VALUES($1,$2,$3,$4,$5,$6,$7)`,[req.params.id,team,grant.storageId,grant.read,grant.create,grant.update,grant.delete]);
        }
      } else {
        await client.query(
          'DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn',
          [req.params.id],
        );
      }
      if(other.data){
        for(const selected of other.data){
          const exists=await client.query('SELECT 1 FROM doc_space WHERE doc_space_idntfr=$1',[selected.spaceId]);
          if(!exists.rowCount) throw new HttpError(400,'등록된 팀 공간만 지정할 수 있습니다.');
          if(!selected.access){
            await client.query('DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2',[req.params.id,selected.spaceId]);
            continue;
          }
          for(const grant of selected.drivePermissions){
            const active=await client.query(`SELECT 1 FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
              AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
              WHERE s.storage_id=$1 AND s.owner_space_idntfr=$2`,[grant.storageId,selected.spaceId]);
            if(!active.rowCount) throw new HttpError(400,'소속 팀의 활성 드라이브만 지정할 수 있습니다.');
          }
          const updated=await client.query(`UPDATE doc_space_acs_authrt SET team_role_cd=$3,trash_purge_yn=$4,root_acl_enabled=true
            WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2`,[req.params.id,selected.spaceId,selected.role,selected.purge]);
          if(!updated.rowCount) throw new HttpError(409,'팀 초대를 먼저 수락해야 합니다.');
          await client.query('DELETE FROM team_drive_permission WHERE account_id=$1 AND space_id=$2',[req.params.id,selected.spaceId]);
          for(const grant of selected.drivePermissions.filter(g=>g.read))
            await client.query(`INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete)
              VALUES($1,$2,$3,true,$4,$5,$6)`,[req.params.id,selected.spaceId,grant.storageId,grant.create,grant.update,grant.delete]);
        }
        await client.query(`UPDATE doc_space_acs_authrt SET default_yn=true WHERE acnt_idntfr=$1
          AND doc_space_idntfr=(SELECT min(doc_space_idntfr) FROM doc_space_acs_authrt WHERE acnt_idntfr=$1)
          AND NOT EXISTS(SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn)`,[req.params.id]);
      }
      await client.query(
        "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,'account.update',$2)",
        [res.locals.user.id, req.params.id],
      );
    });
    for (const listener of accessListeners.get(req.params.id.toLowerCase()) ?? []) {
      listener.write('data: refresh\n\n');
    }
    res.sendStatus(204);
  });

  router.use((_req, res, next) => {
    if (res.locals.user.status !== 'active' || !res.locals.user.space_id)
      throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    next();
  });
  router.use('/labels',driveLabels(db,personal.labelTrail));
  router.use('/svn-commit',svnPush(settings));
  router.use('/ai-jobs',aiJobs(settings));
  router.use('/ai-folders',aiFolderRoutes(db));
  router.get('/storage-roots', async (_req,res) => {const u=res.locals.user;res.json(await storageRoots(db,u.space_id,false,u.root_acl_enabled?u.id:undefined));});
  router.get('/question-status', async (req,res) => {
    const {id,space_id:space} = res.locals.user;
    const file = req.query.file;
    if (file !== undefined && (typeof file !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(file)))
      throw new HttpError(400,'올바른 파일을 선택하세요.');
    const connection = (await db.query(`SELECT count(*)::int AS grants,max(frst_inq_dt) AS verified
      FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND oauth_clnt_id='cibo-chatgpt'
      AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now()`,[id,space])).rows[0];
    let document = null;
    if (file) {
      const row = (await db.query(`SELECT a.artcl_nm AS name,t.prcs_stts_cd AS extraction,t.idx_stts_cd AS indexing,t.idx_mdl_nm AS model
        FROM doc_artcl a LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2
        AND a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL
        AND ${storageOwnedBy('a.storage_id', '$2')}`,[file,space])).rows[0];
      if (!row) throw new HttpError(404,'파일을 찾을 수 없습니다.');
      const state = !settings.embeddings ? 'disabled' : row.extraction==='failed' || row.indexing==='failed' ? 'failed'
        : row.extraction==='empty' ? 'empty' : row.extraction==='ready' && row.indexing==='ready' && row.model===settings.embeddings.model ? 'ready' : 'pending';
      document = {id:file,name:row.name,state};
    }
    res.set('Cache-Control','private, no-store').json({connection:connection.verified?'verified':connection.grants?'approved':'unconnected',document});
  });
  router.get('/upload-policy', async (_req, res) =>
    res.json({
      limitMiB: await uploadLimit(db, res.locals.user.space_id),
      maxMiB: maxUploadMiB,
    }),
  );
  router.post('/search/passages', async (req, res) => {
    const question = req.body?.question;
    if (
      typeof question !== 'string' ||
      !question.trim() ||
      question.trim().length > 2000
    )
      throw new HttpError(400, '질문을 1~2,000자로 입력하세요.');
    const folderId = z.uuid().optional().safeParse(req.body?.folderId);
    if (!folderId.success) throw new HttpError(400,'검색할 저장소 루트를 확인하세요.');
    if (!settings.embeddings)
      throw new HttpError(
        503,
        '질문 검색용 임베딩 모델이 설정되지 않았습니다.',
      );
    if (req.body?.compare === true) {
      res.json(await compareDocuments(db,settings.embeddings,origin,res.locals.user.space_id,
        {kind:'web',hash:digest(req)},{
          ...parseDocumentFilters(req.body),question:question.trim(),folderId:folderId.data,
          includeWorkDocuments:true,includeToc:false,includeCover:false,limit:5,offset:0,evidencePerBook:2,
        }));
      return;
    }
    res.json(
      await searchPassages(
        db,
        settings.embeddings,
        origin,
        res.locals.user.space_id,
        { kind: 'web', hash: digest(req) },
        question.trim(),
        5,
        undefined, undefined, parseDocumentFilters(req.body), folderId.data,
      ),
    );
  });
  const previews = new PreviewCache();
  router.use('/trash/purge', purgeRoutes(db, settings.backupDirectory, keys => previews.invalidate(keys)));
  router.use((req, res, next) => {
    if (
      !['GET', 'HEAD'].includes(req.method) &&
      res.locals.user.role === 'viewer'
    )
      throw new HttpError(403, '문서 공간 권한이 필요합니다.');
    next();
  });
  router.use(shares.manage);
  router.use(documentNotes(db));
  router.use(entryRoutes(db,()=>settings.embeddings?.model));
  router.get('/folder', async (req, res) => {
    const space = res.locals.user.space_id;
    const folder = await listFolder(db, space, req.query.id, null, 0, true, settings.embeddings?.model);
    await attachLabelIds(db,space,folder.entries);
    await addFolderSvnSummaries(db,space,res.locals.user.id,[folder.current,...folder.entries.filter(item=>item.folder)]);
    if(!folder.current.svn && folder.current.parent_id){
      const {rows:[ancestor]}=await db.query(`WITH RECURSIVE chain AS (
        SELECT artcl_idntfr,up_artcl_idntfr,artcl_nm,ARRAY[artcl_nm] AS path FROM doc_artcl
          WHERE artcl_idntfr=$2 AND doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND ${storageOwnedBy('doc_artcl.storage_id','$1')}
        UNION ALL SELECT a.artcl_idntfr,a.up_artcl_idntfr,a.artcl_nm,a.artcl_nm||c.path FROM chain c
        JOIN doc_artcl a ON a.artcl_idntfr=c.up_artcl_idntfr WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL AND ${storageOwnedBy('a.storage_id','$1')})
        SELECT artcl_idntfr AS id,artcl_nm AS name,array_to_string(path[2:],'/') AS prefix FROM chain
        JOIN svn_folder_policy p ON p.folder_id=artcl_idntfr AND p.space_id=$1 ORDER BY cardinality(path) LIMIT 1`,[space,folder.current.id]);
      if(ancestor){
        await addFolderSvnSummaries(db,space,res.locals.user.id,[ancestor]);
        if(ancestor.svn)folder.current.svnAncestor=ancestor;
      }
    }
    res.set('Cache-Control','private, no-store');
    const actor=res.locals.user;
    const permissions=actor.root_acl_enabled ? (await db.query(`SELECT
      drive_root_allowed($3,$2,storage_id,'read') AS read,drive_root_allowed($3,$2,storage_id,'create') AS create,
      drive_root_allowed($3,$2,storage_id,'update') AS update,drive_root_allowed($3,$2,storage_id,'delete') AS delete
      FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2`,[folder.current.id,space,actor.id])).rows[0] : undefined;
    res.json({ ...folder, ...(permissions&&{permissions}), ...(!req.query.id && {roots:await storageRoots(db,space,false,actor.root_acl_enabled?actor.id:undefined)}), uploadLimitMiB: await uploadLimit(db, space) });
  });
  router.post('/folders', async (req, res) => {
    const name = nameOf(req.body?.name);
    const parent = await folder(db, req.body?.parent, res.locals.user.space_id);
    res.status(201).json(await createEntry(settings,res.locals.user,parent.id,name,null));
  });
  router.post('/copy-group',async(req,res)=>{
    const {group,copyGroup}=await import('./drive-copy.js');
    const args=group.safeParse(req.body);
    if(!args.success)throw new HttpError(400,'복사할 파일과 폴더를 다시 선택하세요.');
    res.json(await copyGroup(settings,res.locals.user,args.data));
  });
  router.post('/copy-file',async(req,res)=>{
    const {input,copyFile}=await import('./drive-copy.js');
    const args=input.safeParse(req.body);
    if(!args.success)throw new HttpError(400,'복사할 파일과 폴더를 다시 선택하세요.');
    res.json(await copyFile(settings,res.locals.user,args.data));
  });
  router.use('/repository-import',repositoryImport(settings));
  router.post('/files', async(req,res)=>{
    const name=fileName(req.query.name);
    const user=res.locals.user;
    const parent=await folder(db,req.query.parent,user.space_id);
    const limit=await uploadLimit(db,user.space_id);
    const saved=await measure('upload',()=>withUpload(req,limit,
      file=>createEntry(settings,user,parent.id,name,file)));
    res.status(201).json(saved);
  });
  async function findFile(id: string, space: number) {
    const { rows } = await db.query(
      `SELECT storage_id,s3_objt_key AS object_key,artcl_nm AS name,display_name AS storage_name
       FROM doc_artcl JOIN object_storage USING(storage_id)
       WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND owner_space_idntfr=$2
         AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL`,
      [id, space],
    );
    if (!rows.length) throw new HttpError(404, '파일을 찾을 수 없습니다.');
    return rows[0] as { storage_id: number; object_key: string; name: string; storage_name: string };
  }
  async function original(file: Awaited<ReturnType<typeof findFile>>) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000).unref();
    try {
      const { s3, bucket } = await storageFor(settings, file.storage_id);
      const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: file.object_key }),
        { abortSignal: controller.signal });
      if (object.Body) return object.Body as Readable;
    } catch {
      // Provider errors can contain request and credential details.
    } finally {
      // The download stream can outlive the S3 response headers.
      clearTimeout(timer);
    }
    throw new StorageReadError(file.storage_name);
  }
  router.get('/recent-files',async(req,res)=>{
    const ids=typeof req.query.ids==='string' ? req.query.ids.split(',') : [];
    if (!(z.array(z.uuid()).min(1).max(18).safeParse(ids).success))
      throw new HttpError(400,'최근 문서 목록을 확인하세요.');
    res.json(await recentFileStates(db,res.locals.user.space_id,[...new Set(ids)]));
  });
  router.get('/files/:id/info',async (req,res) => {
    const info = await fileInfo(db,res.locals.user.space_id,req.params.id,settings.embeddings?.model);
    res.set('Cache-Control','private, no-store').json(info);
  });
  router.get('/files/:id/catalog',async(req,res)=>{
    const {rows:[row]}=await db.query(tree+` SELECT f.artcl_nm AS name,f.cn_ver_no AS revision,
      ${catalogType('f')} AS type,f.manual_doc_type AS "manualType",f.project_nm AS project,
      ${currentCatalog('f')} AS catalog,
      coalesce(t.catalog_req_yn,false) AS queued,t.catalog_fail_rsn AS "catalogError",
      coalesce(t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0,false) AS "canReprocess"
      FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE f.artcl_idntfr=$2 AND f.s3_objt_key IS NOT NULL`,[res.locals.user.space_id,req.params.id]);
    if(!row)throw new HttpError(404,'파일을 찾을 수 없습니다.');
    const {catalog,...file}=row;
    const source = (hit:{segment:number;offset:number;text:string;unit:string;start:number})=>({
      ...hit,previewUrl:previewLink(origin,req.params.id,hit.segment,hit.offset,Array.from(hit.text).length,
        row.revision,/\.(md|pdf|epub)$/i.test(row.name))
    });
    const extracts = (catalog?.extracts ?? []).map(source);
    const topicEvidence = (catalog?.topicEvidence ?? []).map((topic:{label:string;evidence:Parameters<typeof source>[0][]})=>({
      label:topic.label,evidence:topic.evidence.map(source),
    }));
    res.set('Cache-Control','private, no-store').json({...file,ready:Boolean(catalog),topics:catalog?.topics??[],keywords:catalog?.keywords??[],extracts,topicEvidence,
      bibliography:catalog?.bibliography ? {...catalog.bibliography,evidence:catalog.bibliography.evidence ? source(catalog.bibliography.evidence) : null} : null,topicModelOutcome:catalog?.topicModelOutcome??null});
  });
  router.post('/files/:id/catalog',async(req,res)=>{
    const user=res.locals.user;
    if(user.role!=='admin')throw new HttpError(403,'자료 분류는 관리자만 변경할 수 있습니다.');
    await requireEntryRootPermission(db,user,req.params.id,'update');
    if (!req.body || !Object.hasOwn(req.body, 'documentType') || !Object.hasOwn(req.body, 'project'))
      throw new HttpError(400, '자료 유형과 프로젝트를 함께 지정하세요.');
    const {documentType,project}=parseDocumentFilters({
      documentType:req.body.documentType??undefined, project:req.body.project??undefined
    });
    const {rows:[result]}=await db.query(tree+`, target AS MATERIALIZED (
        SELECT artcl_idntfr,manual_doc_type FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NOT NULL
      ), updated AS (
        UPDATE doc_artcl a SET manual_doc_type=$3,project_nm=$4
        FROM target f WHERE f.artcl_idntfr=a.artcl_idntfr AND (
          $3::text IS NULL OR f.manual_doc_type=$3 OR EXISTS (SELECT FROM doc_type_def WHERE doc_type_cd=$3 AND use_yn)
        )
        RETURNING a.artcl_idntfr
      )
      SELECT EXISTS(SELECT FROM target) AS found,EXISTS(SELECT FROM updated) AS saved`,
      [user.space_id,req.params.id,documentType??null,project??null]);
    if (!result.found) throw new HttpError(404,'파일을 찾을 수 없습니다.');
    if (!result.saved) throw new HttpError(400,'자료 유형을 확인하세요.');
    res.sendStatus(204);
  });
  router.get('/files/:id/versions',async(req,res)=>{
    res.json(await listFileVersions(db,res.locals.user.space_id,req.params.id));
  });
  router.post('/files/:id/versions/restore',async(req,res)=>{
    const user=res.locals.user;
    res.json(await restoreFileVersion(settings,user,req.params.id,req.body?.sourceRevision,req.body?.expectedRevision,async c=>{
      const access=await c.query(`SELECT 1 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
        JOIN doc_space_acs_authrt m USING(acnt_idntfr)
        WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND a.acnt_idntfr=$2 AND m.doc_space_idntfr=$3 AND s.active_space_idntfr=$3
        AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor') FOR SHARE OF a,s,m`,[digest(req),user.id,user.space_id]);
      if(!access.rowCount) throw new HttpError(403,'문서 편집 권한이 필요합니다.');
    }));
  });
  router.get('/files/:id', async (req, res) => {
    const file = await findFile(req.params.id, res.locals.user.space_id);
    const stream = await original(file);
    res
      .attachment(file.name)
      .type('application/octet-stream')
      .set('X-Content-Type-Options', 'nosniff');
    await measure('download',()=>pipeline(stream, res));
  });
  router.get('/files/:id/thumbnail', async (req, res) => {
    const revision = req.query.revision === undefined ? null : Number(req.query.revision);
    if (revision !== null && (typeof req.query.revision!=='string' ||
      !/^\d+$/.test(req.query.revision) || !Number.isInteger(revision) || revision>2147483647))
      throw new HttpError(400,'파일 버전을 확인하세요.');
    const {
      rows: [thumb],
    } = await db.query(
      `SELECT t.thmb_img FROM doc_artcl a JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE a.artcl_idntfr=$1 AND a.doc_space_idntfr=$2 AND a.del_grp_idntfr IS NULL AND ($3::integer IS NULL OR a.cn_ver_no=$3) AND t.thmb_img IS NOT NULL
        AND ${storageOwnedBy('a.storage_id', '$2')}`,
      [req.params.id, res.locals.user.space_id, revision],
    );
    if (!thumb) throw new HttpError(404, '썸네일이 없습니다.');
    res
      .set('Cache-Control','private, no-store')
      .type('image/jpeg')
      .set('X-Content-Type-Options', 'nosniff')
      .send(thumb.thmb_img);
  });
  router.get('/files/:id/chapters', async (req, res) => {
    const result = await bookContents(
      db,
      res.locals.user.space_id,
      req.params.id,
    );
    res.status(result.status === 'processing' ? 202 : 200).json(result);
  });
  router.get('/files/:id/text', async (req, res) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 8192)
      throw new HttpError(400, '출처 위치를 확인하세요.');
    const page = await readText(
      db,
      res.locals.user.space_id,
      req.params.id,
      offset,
    );
    res.status(page.status === 'processing' ? 202 : 200).json(page);
  });
  router.post('/files/:id/text/retry', async (req, res) => {
    await findFile(req.params.id, res.locals.user.space_id);
    await db.query(
      "UPDATE doc_artcl_txt SET prcs_stts_cd='processing',fail_rsn=NULL WHERE artcl_idntfr=$1 AND prcs_stts_cd='failed'",
      [req.params.id],
    );
    res.sendStatus(204);
  });
  router.get('/files/:id/preview', async (req, res) => {
    const file = await findFile(req.params.id, res.locals.user.space_id);
    const ext = extname(file.name).toLowerCase();
    if (!['.pdf', '.md', '.txt', '.docx', '.pptx'].includes(ext))
      throw new HttpError(415, '미리보기를 지원하지 않는 형식입니다.');
    const cached = await previews.acquire(objectIdentity(file.storage_id, file.object_key), () =>
      original(file),
    );
    try {
      if (ext === '.pdf') {
        const header = Buffer.alloc(5);
        await cached.handle.read(header, 0, 5, 0);
        if (header.toString() !== '%PDF-')
          throw new HttpError(422, 'PDF 파일을 읽을 수 없습니다.');
      }
      const range = req.headers.range
        ? byteRange(req.headers.range, cached.size)
        : undefined;
      res.set({
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy':
          "default-src 'none'; frame-ancestors 'self'; base-uri 'none'",
      });
      if (range === null) {
        res
          .set('Content-Range', 'bytes */' + cached.size)
          .status(416)
          .end();
        return;
      }
      // Only validated PDFs are displayed as native documents. Other formats
      // are fetched by the viewer and rendered as text.
      res.type(ext === '.pdf' ? 'application/pdf' : 'application/octet-stream');
      res.set('Content-Disposition', ext === '.pdf' ? 'inline' : 'attachment');
      const start = range?.start ?? 0,
        end = range?.end ?? cached.size - 1;
      if (range)
        res
          .status(206)
          .set('Content-Range', `bytes ${start}-${end}/${cached.size}`);
      res.set('Content-Length', String(end - start + 1));
      if (req.method === 'HEAD' || !cached.size) {
        res.end();
        return;
      }
      await pipeline(readSlice(cached.handle, start, end), res);
    } finally {
      cached.release();
    }
  });
  router.use(((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status =
      error instanceof HttpError
        ? error.status
        : error.code === '42501'
          ? 403
          : error.code === '23505'
          ? 409
          : error.code === '22P02'
            ? 400
            : error.status === 503
              ? 503
              : error.status === 413
                ? 413
                : error.status === 400
                  ? 400
                  : 500;
    if (error instanceof StorageReadError)
      res.set('X-Cibo-Storage-Error', encodeURIComponent(error.message));
    res.status(status).json({
      error:
        error instanceof HttpError
          ? error.message
          : status === 403
            ? '이 팀 드라이브에서 해당 작업 권한이 없습니다.'
            : status === 409
            ? '같은 이름이 있습니다.'
            : status === 413
              ? '요청 크기가 허용 한도를 초과했습니다.'
              : '요청을 처리할 수 없습니다.',
    });
  }) satisfies express.ErrorRequestHandler);
  return router;
}
