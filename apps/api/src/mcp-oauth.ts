import { core, input } from './rust-core.js';
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, transaction } from './drive-db.js';

const clients = {
  'cibo-codex': 'Codex',
  'cibo-chatgpt': 'ChatGPT',
  'cibo-knowledge': 'Cibo Knowledge',
  'cibo-claude': 'Claude',
  'cibo-gemini': 'Gemini CLI',
} as const;
const clientId = z.enum(['cibo-codex', 'cibo-chatgpt', 'cibo-knowledge', 'cibo-claude', 'cibo-gemini']);
const scope = 'documents:read';
const writeScope = 'documents:write';
const editScope = 'documents:edit';
const trashScope = 'documents:trash';
const documentScopes = [scope, writeScope, editScope, trashScope];
const services = ['mail:read','mail:draft','mail:send','repository:read','repository:write','storage:read','storage:write'] as const;
const scopes = [...documentScopes,...services];
function dependenciesMet(values:string[]) {
  const has=(value:string)=>values.includes(value);
  return (!has('mail:send') || has('mail:draft')) && (!has('mail:draft') || has('mail:read'))
    && (!has('repository:write') || (has('repository:read') && has('storage:read')))
    && (!has('storage:write') || has('storage:read'));
}
function grantedScopes(row:{wrt_aprv_yn:boolean;edit_aprv_yn:boolean;trash_aprv_yn:boolean;service_scopes?:string[]|null}) {
  return documentScopes.filter(s=>s===scope || (s===writeScope ? row.wrt_aprv_yn : s === editScope ? row.edit_aprv_yn : row.trash_aprv_yn)).concat(row.service_scopes??[]);
}
function validScopes(value: unknown) {
  if (core) return typeof value==='string' && !!input(core,value).oauth_valid();
  return typeof value === 'string' && dependenciesMet(value.split(' ')) && value.split(' ').includes(scope) && (!value.split(' ').some(s => s === editScope || s === trashScope) || value.split(' ').includes(writeScope)) && value.split(' ').every(item => scopes.includes(item));
}
const secret = () => randomBytes(32).toString('base64url');
const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const resourceUrl = (origin: string, knowledge = false) =>
  origin + (knowledge ? '/api/knowledge-mcp' : '/api/mcp');
const resourceMetadata = (origin: string, knowledge: boolean) =>
  origin + '/.well-known/oauth-protected-resource' + new URL(resourceUrl(origin, knowledge)).pathname;

export function oauthChallenge(origin: string, knowledge = false) {
  return `Bearer realm="cibo-drive", resource_metadata="${resourceMetadata(origin, knowledge)}", scope="${scope}"`;
}

export function accessDigest(token: string, origin: string, knowledge = false) {
  return sha256(
    token.startsWith('cibo_oauth_')
      ? resourceUrl(origin, knowledge) + '\n' + token
      : token,
  );
}

export function oauthDiscovery(origin: string) {
  const router = express.Router();
  router.get(
    ['/oauth-protected-resource', '/oauth-protected-resource/api/mcp'],
    (_, res) =>
      res.json({
        resource: resourceUrl(origin),
        authorization_servers: [origin],
        scopes_supported: scopes,
        bearer_methods_supported: ['header'],
      }),
  );
  router.get('/oauth-protected-resource/api/knowledge-mcp', (_, res) =>
    res.json({
      resource: resourceUrl(origin, true),
      authorization_servers: [origin],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    }),
  );
  router.get('/oauth-authorization-server', (_, res) =>
    res.json({
      issuer: origin,
      authorization_response_iss_parameter_supported: true,
      authorization_endpoint: origin + '/api/oauth/authorize',
      registration_endpoint: origin + '/api/oauth/register',
      token_endpoint: origin + '/api/oauth/token',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: scopes,
    }),
  );
  return router;
}

// Exact callback assigned to the Cibo Drive submission in the OpenAI portal.
const portalCallback = 'https://chatgpt.com/connector/oauth/PlsfTqf2suSu';
const authorizeRequest = z.object({
  client_id: clientId,
  response_type: z.literal('code'),
  redirect_uri: z.string().max(2048).refine(value => URL.canParse(value)),
  state: z.string().min(1).max(1024),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal('S256'),
  resource: z.string().optional(),
  scope: z.string().refine(validScopes).optional(),
});

function validCallback(id: keyof typeof clients, redirectUri: string, origin: string) {
  if (id === 'cibo-chatgpt' && redirectUri === portalCallback) return true;
  if (id === 'cibo-chatgpt' || id === 'cibo-knowledge') return redirectUri === 'https://chatgpt.com/connector_platform_oauth_redirect';
  if (id === 'cibo-claude') return redirectUri === 'https://claude.ai/api/mcp/auth_callback';
  if (id === 'cibo-gemini') return /^http:\/\/localhost:[1-9]\d{0,4}\/oauth\/callback$/.test(redirectUri);
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback(?:\/[A-Za-z0-9_-]{12})?$/.test(redirectUri)) return false;
  const { pathname } = new URL(redirectUri);
  // Older Codex versions append the first 12 base64url characters of the
  // MCP server URL's SHA-256 digest. Allow exactly that server's legacy path.
  const callbackId = createHash('sha256')
    .update(resourceUrl(origin))
    .digest('base64url')
    .slice(0, 12);
  return pathname === '/callback' || pathname === '/callback/' + callbackId;
}

// Older connections may replay the full pre-0.2.2 grant at reconnect.
// Keep this signature for diagnostics and token exchange compatibility only.
const legacyBundle = new Set([
  scope, 'mail:read', 'mail:draft', 'mail:send',
  'repository:read', 'repository:write', 'storage:read',
]);
function isLegacyBundle(client: string, requested: string) {
  if (client !== 'cibo-chatgpt') return false;
  const values = new Set(requested.split(' '));
  return values.size === legacyBundle.size && [...values].every(value => legacyBundle.has(value));
}

export function authorization(input: unknown, origin: string) {
  const request = authorizeRequest.safeParse(input);
  if (
    !request.success ||
    (request.data.state.length > 512 && request.data.redirect_uri !== portalCallback) ||
    !validCallback(request.data.client_id, request.data.redirect_uri, origin) ||
    (request.data.resource !== undefined &&
      request.data.resource !== resourceUrl(origin, request.data.client_id === 'cibo-knowledge')) ||
    (request.data.client_id === 'cibo-knowledge' && (request.data.scope ?? scope) !== scope)
  )
    throw new HttpError(400, 'Codex의 OAuth 요청 주소와 설정을 확인하세요.');
  // Display the validated request intact. Approval grants only selected services.
  return request.data;
}

// One public native software client shared across installations. A registration
// cannot add callbacks or grant access. The code remains bound to PKCE and URI.
const desktopRegistration = z.object({
  client_name: z.literal('Codex'),
  application_type: z.literal('native'),
  token_endpoint_auth_method: z.literal('none'),
  redirect_uris: z.tuple([z.string().max(150)]),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).min(1).max(2)
    .refine(v => v.includes('authorization_code') && new Set(v).size === v.length),
  response_types: z.tuple([z.literal('code')]),
  scope: z.literal('documents:read').optional(),
}).strict();

export function oauthProtocolRoutes({ db, origin }: Settings) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (req.path === '/authorize' || req.path === '/token') {
      const stage = req.path === '/authorize' ? 'authorize' : 'token';
      res.once('finish', () => console.info(JSON.stringify({
        event: 'mcp_oauth', stage, status: res.statusCode,
      })));
    }
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  router.post('/register', express.json({limit: '4kb', strict: true}), (req, res) => {
    const registration = desktopRegistration.safeParse(req.body);
    if (!registration.success)
      return res.status(400).json({error: 'invalid_client_metadata'});
    const uri = registration.data.redirect_uris[0];
    if (!URL.canParse(uri) || !validCallback('cibo-codex', uri, origin) ||
        Number(new URL(uri).port) < 1024)
      return res.status(400).json({error: 'invalid_redirect_uri'});
    return res.status(201).json({...registration.data, client_id: 'cibo-codex', scope});
  });
  router.get('/authorize', (req, res) => {
    const request = authorization(req.query, origin);
    if (request.client_id === 'cibo-chatgpt') {
      const raw = String(req.query.scope ?? '');
      console.info(JSON.stringify({
        event: 'mcp_scope_request', portal: request.redirect_uri === portalCallback,
        requested: raw ? new Set(raw.split(' ')).size : 0,
        legacyBundle: isLegacyBundle(request.client_id, raw),
        presented: new Set((request.scope ?? scope).split(' ')).size,
      }));
    }
    const url = new URL('/', origin);
    url.hash = new URLSearchParams({ ...request, cibo_oauth: '1' }).toString();
    res.redirect(303, url.href);
  });
  router.post(
    '/token',
    express.urlencoded({ extended: false, limit: '8kb' }),
    async (req, res) => {
      const body = req.body ?? {};
      if (!clientId.safeParse(body.client_id).success)
        return res.status(400).json({ error: 'invalid_client' });
      const knowledge = body.client_id === 'cibo-knowledge';
      if (body.resource !== undefined && body.resource !== resourceUrl(origin, knowledge))
        return res.status(400).json({ error: 'invalid_target' });
      if (body.scope !== undefined && (!validScopes(body.scope) || (knowledge && body.scope !== scope)))
        return res.status(400).json({ error: 'invalid_scope' });
      const refresh = body.grant_type === 'refresh_token';
      if (!refresh && body.grant_type !== 'authorization_code')
        return res.status(400).json({ error: 'unsupported_grant_type' });
      if (refresh && process.env.CIBO_MCP_TIMING === 'true' && body.client_id === 'cibo-chatgpt') {
        const legacy = isLegacyBundle(body.client_id, body.scope ?? '');
        res.once('finish', () => console.info(JSON.stringify({event:'mcp_refresh', legacy, status:res.statusCode})));
      }
      const proof = refresh ? body.refresh_token : body.code;
      if (typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof))
        return res.status(400).json({ error: 'invalid_grant' });
      if (
        !refresh &&
        (typeof body.code_verifier !== 'string' ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier) ||
          typeof body.redirect_uri !== 'string')
      )
        return res.status(400).json({ error: 'invalid_grant' });
      const accessToken = 'cibo_oauth_' + secret(),
        refreshToken = secret();
      const condition = refresh
        ? 't.rfrsh_tkn_sha256=$1 AND t.rfrsh_expry_dt>now()'
        : 't.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge=$5 AND t.oauth_redirect_url=$6';
      const proofHash = sha256(proof);
      const updated = await transaction(db, async (client) => {
        const result = await client.query(
          `UPDATE mcp_acs_tkn t SET tkn_sha256=$3, expry_dt=now()+interval '1 hour',
        rfrsh_tkn_sha256=$4, rfrsh_expry_dt=now()+interval '90 days',
        pkce_challenge=NULL, oauth_redirect_url=NULL
        WHERE ${condition} AND t.oauth_rsrc_url=$2 AND t.oauth_clnt_id=$${refresh ? 5 : 7}
        AND EXISTS (SELECT 1 FROM user_acnt a
          WHERE a.acnt_idntfr=t.acnt_idntfr AND a.acnt_stts_cd='active' AND (
          t.personal_mail_yn OR (t.doc_space_idntfr IS NULL AND t.oauth_clnt_id IS DISTINCT FROM 'cibo-knowledge') OR
          EXISTS (SELECT 1 FROM doc_space_acs_authrt m WHERE m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr)))
        RETURNING t.service_scopes,t.tkn_idntfr,t.wrt_aprv_yn,t.edit_aprv_yn,t.trash_aprv_yn`,
          [
            proofHash,
            resourceUrl(origin, knowledge),
            accessDigest(accessToken, origin, knowledge),
            sha256(refreshToken),
            ...(refresh
              ? []
              : [
                  createHash('sha256')
                    .update(body.code_verifier)
                    .digest('base64url'),
                  body.redirect_uri,
                ]),
            body.client_id,
          ],
        );
        if (result.rowCount && body.scope !== undefined) {
          const granted = grantedScopes(result.rows[0]);
          // Both code exchange and refresh may echo the legacy request.
          // An echoed request never expands the stored grant. Keep refresh strict.
          const exchangeScope = isLegacyBundle(body.client_id, body.scope) &&
            (!refresh || granted.length === 1) &&
            granted.every(item => legacyBundle.has(item))
            ? granted.join(' ') : body.scope;
          if (exchangeScope.split(' ').some((item: string) => !granted.includes(item)) ||
              (refresh && granted.some(item=>!body.scope.split(' ').includes(item))))
            throw new HttpError(400, '승인된 연결의 권한 범위를 확인하세요.');
        }
        if (refresh) {
          if (result.rowCount) {
            await client.query(
              'INSERT INTO mcp_rfrsh_tkn_hstry (rfrsh_tkn_sha256,tkn_idntfr) VALUES ($1,$2)',
              [proofHash, result.rows[0].tkn_idntfr],
            );
          } else {
            // A second UPDATE racing with rotation waits for the winning
            // transaction. This statement can then see its committed history.
            await client.query(
              `DELETE FROM mcp_acs_tkn t USING mcp_rfrsh_tkn_hstry h
                WHERE h.rfrsh_tkn_sha256=$1 AND t.tkn_idntfr=h.tkn_idntfr
                  AND t.oauth_rsrc_url=$2 AND t.oauth_clnt_id=$3 AND t.rfrsh_expry_dt>now()`,
              [proofHash, resourceUrl(origin, knowledge), body.client_id],
            );
          }
        }
        return result;
      });
      if (!updated.rowCount)
        return res.status(400).json({ error: 'invalid_grant' });
      if (body.client_id === 'cibo-chatgpt') {
        console.info(JSON.stringify({
          event: 'mcp_scope_grant', refresh, granted: grantedScopes(updated.rows[0]).length,
        }));
      }
      return res.json({
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: grantedScopes(updated.rows[0]).join(' '),
      });
    },
  );
  return router;
}

export function oauthConsentRoutes({ db, origin }: Settings) {
  const router = express.Router();
  router.post('/approve', async (req, res) => {
    const request = authorization(req.body, origin);
    const user = res.locals.user;
    const redirect = new URL(request.redirect_uri);
    redirect.searchParams.set('state', request.state);
    redirect.searchParams.set('iss', origin);
    if (req.body.approve === false) {
      redirect.searchParams.set('error', 'access_denied');
      return res.json({ redirect: redirect.href });
    }
    if (user.status !== 'active' || (!user.space_id && request.client_id === 'cibo-knowledge'))
      throw new HttpError(403, '활성 계정과 필요한 문서 공간 접근권한이 필요합니다.');
    if (req.body.spaceId !== undefined && req.body.spaceId !== user.space_id)
      throw new HttpError(403, '선택한 팀이 변경되었습니다.');
    if (req.body.approve !== true)
      throw new HttpError(400, '읽기 권한 승인 여부를 확인하세요.');
    const requested = request.scope?.split(' ') ?? [];
    const selected = z.array(z.enum(services)).safeParse(req.body.serviceScopes ?? []);
    if (!selected.success || !dependenciesMet(selected.data) || selected.data.some(s=>!requested.includes(s)))
      throw new HttpError(400,'요청된 서비스 권한을 확인하세요.');
    const granted = services.filter(s=>selected.data.includes(s));
    if (!user.space_id && granted.some(s=>((s==='storage:write'||s==='storage:read') && request.client_id!=='cibo-chatgpt') || s==='repository:write'))
      throw new HttpError(403,'이 작업에는 연결된 팀 공간이 필요합니다.');
    if (!user.space_id && granted.includes('mail:read') &&
        (req.body.approvePersonalMail!==true || !['cibo-chatgpt','cibo-codex'].includes(request.client_id)))
      throw new HttpError(403,'개인 메일 권한 동의가 필요합니다.');
    const personalMail = granted.includes('mail:read') && req.body.approvePersonalMail === true &&
      (request.client_id === 'cibo-chatgpt' || request.client_id === 'cibo-codex');
    // Consent may narrow requested team scopes, never add them.
    const readOnly = req.body.readOnlyTeam === true;
    const write = !readOnly && !!request.scope?.split(' ').includes(writeScope);
    const edit = !readOnly && !!request.scope?.split(' ').includes(editScope);
    const trash = !readOnly && !!request.scope?.split(' ').includes(trashScope);
    if (request.client_id === 'cibo-chatgpt' && !write && req.body.approveOriginals === true)
      throw new HttpError(403,'읽기 전용 연결에는 원본 다운로드 권한을 추가할 수 없습니다.');
    if (!user.space_id && (write || edit || trash || req.body.approveOriginals === true))
      throw new HttpError(403,'팀 파일 작업에는 팀 공간이 필요합니다.');
    if (trash && req.body.approveTrash !== true) throw new HttpError(403,'휴지통 관리 승인이 필요합니다.');
    if(edit && req.body.approveEdit !== true) throw new HttpError(403,'기존 항목 편집 승인이 필요합니다.');
    if (write && (req.body.approveWrite !== true || !['editor','admin'].includes(user.role)))
      throw new HttpError(403, '활성 편집자 또는 관리자의 별도 쓰기 승인이 필요합니다.');
    // A public client can be shared by several installations. Only the assigned
    // callback or explicit web opt-in selects this display mode. It cannot grant access.
    const stableCatalog = request.client_id==='cibo-chatgpt' &&
      (request.redirect_uri===portalCallback || req.body.webCatalog===true);
    const code = secret();
    await transaction(db, async (client) => {
      const locked = user.space_id === null
        ? await client.query("SELECT role_cd FROM user_acnt WHERE acnt_idntfr=$1 AND acnt_stts_cd='active' FOR UPDATE",[user.id])
        : await client.query(
          `SELECT m.team_role_cd AS role_cd FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr)
           WHERE a.acnt_idntfr=$1 AND a.acnt_stts_cd='active' AND m.doc_space_idntfr=$2
           FOR UPDATE OF a FOR SHARE OF m`, [user.id,user.space_id]);
      if (!locked.rowCount || (write && !['admin','editor'].includes(locked.rows[0].role_cd)))
        throw new HttpError(403,'현재 계정으로 요청한 권한을 승인할 수 없습니다.');
      await client.query(
        'DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND coalesce(rfrsh_expry_dt,expry_dt)<=now()',
        [user.id],
      );
      const {
        rows: [result],
      } = await client.query(
        'SELECT count(*)::int AS total FROM mcp_acs_tkn WHERE acnt_idntfr=$1',
        [user.id],
      );
      if (result.total >= 10)
        throw new HttpError(409, '기존 연결을 해제한 뒤 다시 승인하세요.');
      await client.query(
        `INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,expry_dt,oauth_rsrc_url,oauth_redirect_url,pkce_challenge,oauth_clnt_id,wrt_aprv_yn,edit_aprv_yn,trash_aprv_yn,original_read_yn,personal_mail_yn,service_scopes,personal_naver_yn)
         VALUES ($1,$2,$8,$3,now()+interval '3 minutes',$4,$5,$6,$7,$9,$10,$11,$12,$13,$14,$15)`,
        [
          user.id,
          user.space_id,
          sha256(code),
          resourceUrl(origin, request.client_id === 'cibo-knowledge'),
          request.redirect_uri,
          request.code_challenge,
          request.client_id,
          clients[request.client_id] + (stableCatalog ? ' · Web 0.2.7' : '') + (trash ? ' · 휴지통 관리' : edit ? ' · 파일 편집' : write ? ' · 읽기 및 쓰기' : ' · 브라우저 로그인'),
          write, edit, trash, request.client_id !== 'cibo-knowledge' && req.body.approveOriginals === true, personalMail, granted, !user.space_id && personalMail && req.body.approveNaverMail===true,
        ],
      );
    });
    redirect.searchParams.set('code', code);
    return res.json({ redirect: redirect.href });
  });
  return router;
}
