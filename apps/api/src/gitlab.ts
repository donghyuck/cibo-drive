import {pipelineById,lookupError,type GitLabGet} from './gitlab-ci-evidence.js';
import {inspectIssue} from './implementation-review.js';
import { randomUUID, createHash } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';
import { HttpError, transaction } from './drive-db.js';
import { requestSvnHistory } from './svn-transport.js';
import { tokenAccess, personalTokenAccess } from './evidence-search.js';
import { aiTree } from './drive-reads.js';
import type { Settings } from './drive.js';

const missing = () =>
  new HttpError(
    404,
    '접근 가능한 GitLab 연결 또는 프로젝트를 찾을 수 없습니다.',
  );
const invalid = () =>
  new HttpError(400, 'GitLab 서버, 프로젝트와 조회 조건을 확인하세요.');
const failure = () =>
  new HttpError(
    502,
    'GitLab 응답을 확인하지 못했습니다. 서버와 네트워크 상태를 확인하세요.',
  );
function parse<T>(schema: z.ZodType<T>, v: unknown) {
  const r = schema.safeParse(v);
  if (!r.success) throw invalid();
  return r.data;
}
const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const path = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) =>
    v
      .split('/')
      .every(
        (p) => p && p !== '.' && p !== '..' && !/[\\%\x00-\x1f\x7f]/.test(p),
      ),
  );
const page = z.number().int().min(1).max(10000).optional();
export const readInput = {
  bindingId: z.uuid(),
  kind: z.enum([
    'branches',
    'tree',
    'file',
    'search',
    'commits',
    'commit',
    'diff',
    'issues',
    'issue',
    'merge_requests',
    'merge_request',
    'pipelines',
    'pipeline',
    'wikis',
    'wiki',
  ]),
  ref: text.optional(),
  path: path.optional(),
  query: text.optional(),
  iid: number.optional(),
  sha: z
    .string()
    .regex(/^[a-f0-9]{7,64}$/i)
    .optional(),
  page,
};
const input = z.object(readInput).strict();
type Query = z.infer<typeof input>;
type Actor = { id: string; space_id: number | null };
type Connection = {
  id: string;
  account_id: string;
  origin: string;
  user_id: string;
  username: string;
  sealed_token: string;
};
const aad = (c: Pick<Connection, 'id' | 'origin' | 'account_id' | 'user_id'>) =>
  JSON.stringify(['gitlab', c.account_id, c.id, c.origin, String(c.user_id)]);
const address = (raw: string) => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw invalid();
  return url.origin;
};
const idFields = 'c.id,c.origin,c.username';
const labels = z.array(z.uuid()).max(30);
const selection = z.object({ labels, reviewEnabled: z.boolean() }).strict();
const project = z.object({
  id: number,
  path_with_namespace: path,
  default_branch: z.string().nullable().optional(),
});
const group = z.object({ id: number, full_path: path });
const perPage = 20;
let active = 0;
export async function gitlabRead(url: URL, token: string, binary = false) {
  if (active >= 2)
    throw new HttpError(429, 'GitLab 조회 중입니다. 잠시 후 다시 시도하세요.');
  active++;
  try {
    const response = await requestSvnHistory(url, {
      method: 'GET',
      body: '',
      headers: token
        ? { 'PRIVATE-TOKEN': token, Accept: binary ? 'application/octet-stream' : 'application/json' }
        : { Accept: 'application/json' },
      signal: AbortSignal.timeout(binary ? 3600000 : 15000),
    });
    if (!token && response.status === 401)
      return { body: { reachable: true }, next: null };
    if (response.status === 401)
      throw new HttpError(
        401,
        'GitLab 토큰이 만료되었거나 올바르지 않습니다. 토큰을 다시 등록하세요.',
      );
    if (response.status === 403)
      throw new HttpError(
        403,
        'GitLab에서 해당 작업의 읽기 권한을 확인하세요.',
      );
    if (response.status === 404) throw missing();
    if (response.status === 429)
      throw new HttpError(429, 'GitLab 조회 한도에 도달했습니다.');
    if (response.status !== 200 || !response.body) throw failure();
    if (binary) return {body: response as unknown, next:null};
    const reader = response.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (
        let part = await reader.read();
        !part.done;
        part = await reader.read()
      ) {
        size += part.value.length;
        if (size > 1024 * 1024)
          throw new HttpError(
            413,
            'GitLab 응답이 1 MiB를 초과합니다. 더 작은 파일이나 범위를 선택하세요.',
          );
        parts.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const next = response.headers.get('x-next-page');
    return {
      body: JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown,
      next: next === null ? undefined : next ? Number(next) : null,
    };
  } catch (e) {
    if (e instanceof HttpError && e.status !== 422) throw e;
    if (e instanceof Error && ['AbortError', 'TimeoutError'].includes(e.name))
      throw new HttpError(
        504,
        'GitLab 연결 시간 초과 · Cibo 서버에서 GitLab HTTPS 접속이 가능한지 확인하세요.',
      );
    throw failure();
  } finally {
    active--;
  }
}
type Params = Record<string, string | number | undefined>;
function route(q: Query): [string, Params] {
  const ref = q.ref,
    search = q.query;
  switch (q.kind) {
    case 'branches':
      return ['repository/branches', { search }];
    case 'tree':
      return ['repository/tree', { ref, path: q.path }];
    case 'file':
      if (!q.path) throw invalid();
      return [
        'repository/files/' + encodeURIComponent(q.path),
        { ref: ref ?? 'HEAD' },
      ];
    case 'search':
      if (!search) throw invalid();
      return ['search', { scope: 'blobs', search, ref }];
    case 'commits':
      return ['repository/commits', { ref_name: ref, path: q.path }];
    case 'commit':
    case 'diff':
      if (!q.sha) throw invalid();
      return [
        'repository/commits/' + q.sha + (q.kind === 'diff' ? '/diff' : ''),
        {},
      ];
    case 'issues':
    case 'merge_requests':
      return [q.kind, { search }];
    case 'pipelines':
      return ['pipelines', { ref }];
    case 'issue':
    case 'merge_request':
    case 'pipeline':
      if (!q.iid) throw invalid();
      return [q.kind + 's/' + q.iid, {}];
    case 'wikis':
      return ['wikis', { with_content: 'false' }];
    case 'wiki':
      if (!q.path) throw invalid();
      return ['wikis/' + encodeURIComponent(q.path), {}];
  }
}
function present(raw: unknown, kind: Query['kind']) {
  const item = parse(z.record(z.string(), z.unknown()), raw);
  const result: Record<string, unknown> = {};
  for (const key of [
    'id',
    'iid',
    'name',
    'path',
    'type',
    'title',
    'state',
    'status',
    'sha',
    'short_id',
    'ref',
    'created_at',
    'updated_at',
    'closed_at',
    'due_date',
    'committed_date',
    'source_branch',
    'target_branch',
    'slug',
    'file_path',
    'commit_id',
    'old_path',
    'new_path',
    'new_file',
    'renamed_file',
    'deleted_file',
    'collapsed',
    'too_large',
    'startline',
    'default',
    'protected',
  ]) {
    const value = item[key];
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      typeof value === 'number'
    )
      result[key] = value;
  }
  if (kind === 'branches') result.commit = (item.commit as { id?: string })?.id;
  const author = (item.author as { name?: string })?.name ?? item.author_name;
  if (typeof author === 'string') result.author = author;
  const content =
    kind === 'file'
      ? undefined
      : (item.diff ??
        item.data ??
        item.description ??
        item.message ??
        item.content);
  if (typeof content === 'string') {
    result.text = content.slice(0, kind === 'wiki' ? 12000 : 2000);
    result.truncated = result.text !== content;
  }
  return result;
}
export function gitlab(settings: Settings) {
  const { db, serverEnv: env = process.env } = settings;
  const origins = (env.CIBO_GITLAB_ORIGINS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map(address);
  const configured =
    env.CIBO_STORAGE_BINDING_MODE !== 'recovery' &&
    /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');
  const call = async (
    origin: string,
    token: string,
    endpoint: string,
    params: Params = {},
    binary = false,
  ) => {
    if (!configured)
      throw new HttpError(
        403,
        'GitLab 연결 설정을 확인하세요.',
      );
    const url = new URL('/api/v4/' + endpoint, address(origin));
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(key, String(value));
    return (settings.gitlabRead ?? gitlabRead)(url, token, binary);
  };
  async function probe(value: unknown) {
    await call(address(parse(text, value)), '', 'user');
    return { reachable: true };
  }
  async function account(u: Actor, id: string) {
    const {
      rows: [c],
    } = await db.query<Connection>(
      'SELECT * FROM gitlab_connection WHERE account_id=$1 AND id=$2',
      [u.id, id],
    );
    if (!c) throw missing();
    return c;
  }
  function client(c: Connection) {
    const token = z.string().parse(openSecret(env, aad(c), c.sealed_token));
    return (ep: string, args: Params = {}) => call(c.origin, token, ep, args);
  }
  async function connect(u: Actor, raw: unknown) {
    const data = parse(
      z
        .object({
          origin: text,
          token: z
            .string()
            .trim()
            .min(8)
            .max(512)
            .regex(/^[!-~]+$/),
        })
        .strict(),
      raw,
    );
    const origin = address(data.origin);
    const who = parse(
      z.object({ id: number, username: text }),
      (await call(origin, data.token, 'user')).body,
    );
    const rights = parse(
      z.object({ scopes: z.array(z.string()) }),
      (await call(origin, data.token, 'personal_access_tokens/self')).body,
    );
    if (
      !rights.scopes.includes('read_api') ||
      rights.scopes.some(
        (s) => !['read_api', 'read_user', 'read_repository'].includes(s),
      )
    )
      throw new HttpError(
        403,
        'read_api 범위의 읽기 전용 개인 액세스 토큰을 사용하세요.',
      );
    return transaction(db, async (tx) => {
      await tx.query(
        'SELECT acnt_idntfr FROM user_acnt WHERE acnt_idntfr=$1 FOR UPDATE',
        [u.id],
      );
      const {
        rows: [old],
      } = await tx.query(
        'SELECT id FROM gitlab_connection WHERE account_id=$1 AND origin=$2 AND user_id=$3',
        [u.id, origin, who.id],
      );
      const id = old?.id ?? randomUUID();
      const sealed = sealSecret(
        env,
        aad({ id, origin, user_id: String(who.id), account_id: u.id }),
        data.token,
      );
      await tx.query(
        'INSERT INTO gitlab_connection(id,account_id,origin,user_id,username,sealed_token) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET username=excluded.username,sealed_token=excluded.sealed_token',
        [id, u.id, origin, who.id, who.username, sealed],
      );
      return { id, username: who.username, origin };
    });
  }
  async function projects(u: Actor, review = false, labelId?: string) {
    const { rows } = await db.query(
      `SELECT p.id AS "bindingId",p.connection_id AS "connectionId",p.project_id::text AS "projectId",p.project_path AS path,c.origin,p.space_id IS NULL AS personal,p.review_enabled AS "reviewEnabled",
    ARRAY(SELECT label FROM gitlab_project_label x WHERE x.project=p.id ORDER BY label) AS labels
    FROM gitlab_project p JOIN gitlab_connection c ON c.id=p.connection_id
    WHERE c.account_id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND (NOT $3 OR p.review_enabled)
    AND ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM gitlab_project_label t WHERE t.project=p.id AND t.label=$4)) ORDER BY p.project_path`,
      [u.id, u.space_id, review, labelId ?? null],
    );
    return rows;
  }
  async function catalog(u: Actor) {
    const accounts = await db.query(
      'SELECT ' +
        idFields +
        ' FROM gitlab_connection c WHERE c.account_id=$1 ORDER BY c.origin,c.username',
      [u.id],
    );
    const choices = await db.query(
      'SELECT id,name,color,aliases FROM drive_label WHERE space_id=$1 ORDER BY name',
      [u.space_id],
    );
    return {
      configured,
      hasTeam: u.space_id!==null,
      origins:u.space_id===null?[]:origins,
      accounts: accounts.rows,
      labels: choices.rows,
      projects: await projects(u),
    };
  }
  async function discover(u: Actor, raw: unknown) {
    const q = parse(
      z
        .object({
          connectionId: z.uuid(),
          groups: z.boolean().optional(),
          groupId: number.optional(),
          query: text.optional(),
          page,
        })
        .strict(),
      raw,
    );
    const c = await account(u, q.connectionId);
    const endpoint = q.groups
      ? 'groups'
      : q.groupId
        ? 'groups/' + q.groupId + '/projects'
        : 'projects';
    const res = await client(c)(endpoint, {
      page: q.page ?? 1,
      per_page: perPage,
      search: q.query,
      membership: q.groups || q.groupId ? undefined : 'true',
      include_subgroups: q.groupId ? 'true' : undefined,
      simple: q.groups ? undefined : 'true',
    });
    const rows = parse(z.array(z.unknown()).max(perPage), res.body);
    if ((await account(u, c.id)).sealed_token !== c.sealed_token)
      throw missing();
    return {
      items: rows.map((x) => (q.groups ? parse(group, x) : parse(project, x))),
      nextPage:
        res.next === undefined && rows.length === perPage
          ? (q.page ?? 1) + 1
          : (res.next ?? null),
    };
  }
  async function attach(u: Actor, raw: unknown) {
    const q = parse(
      z.object({ connectionId: z.uuid(), projectId: number, personal: z.boolean().optional() }).strict(),
      raw,
    );
    const c = await account(u, q.connectionId);
    const p = parse(project, (await client(c)('projects/' + q.projectId)).body);
    if (p.id !== q.projectId) throw missing();
    const space = q.personal ? null : u.space_id;
    const conflict = space === null
      ? '(connection_id,project_id) WHERE space_id IS NULL'
      : '(connection_id,space_id,project_id)';
    const { rows: [result] } = await db.query(
      `INSERT INTO gitlab_project(connection_id,space_id,project_id,project_path) SELECT id,$2,$3,$4 FROM gitlab_connection WHERE id=$1 AND account_id=$5 AND sealed_token=$6 ON CONFLICT ${conflict} DO UPDATE SET project_path=excluded.project_path RETURNING id`,
      [c.id, space, p.id, p.path_with_namespace, u.id, c.sealed_token],
    );
    if (!result) throw missing();
    return result;
  }
  async function configure(u: Actor, id: string, raw: unknown) {
    const q = parse(selection, raw);
    await transaction(db, async (tx) => {
      const { rows:[updated] } = await tx.query(
        'UPDATE gitlab_project p SET review_enabled=$3 FROM gitlab_connection c WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.id=p.connection_id AND c.account_id=$4 RETURNING p.space_id',
        [id, u.space_id, q.reviewEnabled, u.id],
      );
      if (!updated) throw missing();
      if (updated.space_id === null && q.labels.length) throw invalid();
      const ids = [...new Set(q.labels)];
      await tx.query('DELETE FROM gitlab_project_label WHERE project=$1', [id]);
      const result = await tx.query(
        'INSERT INTO gitlab_project_label(space_id,project,label) SELECT space_id,$1,id FROM drive_label WHERE space_id=$2 AND id=ANY($3::uuid[])',
        [id, u.space_id, ids],
      );
      if (result.rowCount !== ids.length) throw invalid();
    });
    return { ok: true };
  }
  async function remove(u: Actor, id: string, whole: boolean) {
    const r = whole
      ? await db.query(
          'DELETE FROM gitlab_connection WHERE id=$1 AND account_id=$2',
          [id, u.id],
        )
      : await db.query(
          'DELETE FROM gitlab_project p USING gitlab_connection c WHERE p.id=$1 AND p.connection_id=c.id AND c.account_id=$2 AND (p.space_id=$3 OR p.space_id IS NULL)',
          [id, u.id, u.space_id],
        );
    if (!r.rowCount) throw missing();
  }
  async function original(u: Actor, bindingId: string, file: string) {
    const q = parse(input, {bindingId,kind:'file',path:file});
    const resolve = async () => {
      const {rows:[row]} = await db.query<Connection & {project_id:string}>(
        'SELECT c.*,p.project_id FROM gitlab_project p JOIN gitlab_connection c ON c.id=p.connection_id WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.account_id=$3',
        [bindingId,u.space_id,u.id]);
      if (!row) throw missing();
      return row;
    };
    const c=await resolve();
    const [endpoint,params]=route(q);
    const token=z.string().parse(openSecret(env,aad(c),c.sealed_token));
    const {body}=await call(c.origin,token,'projects/'+c.project_id+'/'+endpoint+'/raw',params,true);
    if (!(body instanceof Response) || !body.body) throw failure();
    return {response:body, recheck:async()=>{
      const after=await resolve();
      if(after.sealed_token!==c.sealed_token || after.project_id!==c.project_id) throw missing();
    }};
  }
  async function inspectCi(u:Actor,projectPath:string,issues:number[],pipelineIds:number[],includeAcceptance=false){
    if(!issues.length&&!pipelineIds.length)throw invalid();
    const enabled=(await projects(u,true)).filter(p=>p.path===projectPath || p.path.split('/').pop()===projectPath);
    if(enabled.length!==1)throw missing();
    const bindingId=enabled[0].bindingId;
    const resolve=async()=>{
      const {rows:[c]}=await db.query<Connection & {project_id:string;project_path:string}>(
        `SELECT c.*,p.project_id,p.project_path FROM gitlab_project p JOIN gitlab_connection c ON c.id=p.connection_id
         WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.account_id=$3 AND p.review_enabled`,
        [bindingId,u.space_id,u.id]);
      if(!c || c.project_path!==enabled[0].path || String(c.project_id)!==String(enabled[0].projectId))throw missing();
      return c;
    };
    const c=await resolve(),request=client(c),base=c.origin+'/'+c.project_path;
    const get:GitLabGet=(path,params)=>request('projects/'+c.project_id+'/'+path,params);
    const checkedIssues=[];
    for(const iid of new Set(issues)){
      const issue=base+'/-/issues/'+iid;
      try{
        const result=await inspectIssue(get,String(c.project_id),base,iid,true,includeAcceptance);
        checkedIssues.push({iid,issue,...('mr' in result?{mr:result.mr,reported:result.reported}:{}),ci:result.ci,acceptance:result.acceptance,
          reason:'reason' in result?result.reason:undefined});
      }catch(e){checkedIssues.push({iid,issue,ci:lookupError(e,'merge_request')})}
    }
    const pipelines=[];
    for(const id of new Set(pipelineIds))pipelines.push({pipelineId:id,ci:await pipelineById(get,String(c.project_id),base,id)});
    const after=await resolve();
    if(after.sealed_token!==c.sealed_token||after.origin!==c.origin)throw missing();
    return {project:c.project_path,issues:checkedIssues,pipelines,
      rule:'Keep MR-reported counts separate from verified CI tests. pipeline_not_found means no visible pipeline for this exact SHA. report_missing means no published test results. Neither proves tests never ran. Never substitute a branch pipeline.'};
  }
  async function implementation(u:Actor,bindingId:string,labelId:string,iid:number){
    const resolve=async()=>{
      const {rows:[c]}=await db.query<Connection & {project_id:string;project_path:string}>(
        `SELECT c.*,p.project_id,p.project_path FROM gitlab_project p
        JOIN gitlab_connection c ON c.id=p.connection_id
        JOIN gitlab_project_label l ON l.project=p.id AND l.space_id=p.space_id
        WHERE p.id=$1 AND p.space_id=$2 AND c.account_id=$3 AND p.review_enabled AND l.label=$4`,
        [bindingId,u.space_id,u.id,labelId]);
      if(!c)throw missing();
      return c;
    };
    const c=await resolve();
    const request=client(c);
    const result=await inspectIssue((path,params)=>request('projects/'+c.project_id+'/'+path,params),
      String(c.project_id),c.origin+'/'+c.project_path,iid);
    const after=await resolve();
    if(after.sealed_token!==c.sealed_token||after.project_id!==c.project_id||after.project_path!==c.project_path)
      throw missing();
    return result;
  }
  async function read(u: Actor, raw: unknown, review = false, recentIssues=false) {
    const q = parse(input, raw);
    const query = () =>
      db.query<Connection & { project_id: string; project_path: string }>(
        'SELECT c.*,p.project_id,p.project_path FROM gitlab_project p JOIN gitlab_connection c ON c.id=p.connection_id WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.account_id=$3 AND (NOT $4 OR p.review_enabled)',
        [q.bindingId, u.space_id, u.id, review],
      );
    const {
      rows: [c],
    } = await query();
    if (!c) throw missing();
    const [tail, params] = route(q);
    const res = await client(c)('projects/' + c.project_id + '/' + tail, {
      ...params,
      ...(recentIssues&&q.kind==='issues'?{order_by:'updated_at',sort:'desc'}:{}),
      page: q.page ?? 1,
      per_page: perPage,
    });
    const {
      rows: [after],
    } = await query();
    if (!after || after.sealed_token !== c.sealed_token) throw missing();
    const many = Array.isArray(res.body);
    const rawItems = many ? (res.body as unknown[]) : [res.body];
    if (rawItems.length > perPage) throw failure();
    const items = rawItems.map((x) => present(x, q.kind));
    if (q.kind === 'file') {
      const f = parse(
        z.object({
          file_path: path,
          content: z.string(),
          encoding: z.literal('base64'),
          content_sha256: z.string().optional(),
          size: z.number().int().nonnegative(),
        }),
        res.body,
      );
      const bytes = Buffer.from(f.content, 'base64');
      if (
        bytes.length !== f.size ||
        f.file_path !== q.path ||
        (f.content_sha256 &&
          createHash('sha256').update(bytes).digest('hex') !== f.content_sha256)
      )
        throw failure();
      if (bytes.includes(0))
        throw new HttpError(415, '텍스트 파일만 미리 볼 수 있습니다.');
      let body: string;
      try {
        body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new HttpError(415, 'UTF-8 파일을 선택하세요.');
      }
      const start = ((q.page ?? 1) - 1) * 12000;
      return {
        items: [{ ...items[0], text: body.slice(start, start + 12000) }],
        nextPage: start + 12000 < body.length ? (q.page ?? 1) + 1 : null,
      };
    }
    return {
      items,
      nextPage: many
        ? res.next === undefined && items.length === perPage
          ? (q.page ?? 1) + 1
          : (res.next ?? null)
        : null,
    };
  }
  async function authorize(hash: string, u: Actor) {
    if (u.space_id === null) {
      const result=await db.query(`SELECT 1 FROM (${personalTokenAccess('$1')}) a WHERE a.status='active' AND a.member=$2`,[hash,u.id]);
      if (!result.rowCount) throw missing();
      return;
    }
    if (
      !(
        await db.query(
          'SELECT 1 FROM (' +
            tokenAccess('$1') +
            ") a WHERE a.status='active' AND a.member=$2 AND a.space=$3",
          [hash, u.id, u.space_id],
        )
      ).rowCount
    )
      throw missing();
  }
  async function context(u: Actor, name: string) {
    const matches = (
      await db.query(
        'SELECT id,name,aliases,description,inherit FROM drive_label WHERE space_id=$1 AND (lower(name)=lower($2) OR EXISTS(SELECT FROM unnest(aliases) a WHERE lower(a)=lower($2)))',
        [u.space_id, name.normalize('NFC')],
      )
    ).rows;
    if (matches.length !== 1) return { matches: matches.map((x) => x.name) };
    const l = matches[0];
    const team = (
      await db.query(
        aiTree +
          ' SELECT a.artcl_idntfr AS id,a.path,a.s3_objt_key IS NULL AS folder FROM tree a JOIN team_item_label t ON t.item_id=a.artcl_idntfr WHERE t.space_id=$1 AND t.label_id=$2 LIMIT 51',
        [u.space_id, l.id],
      )
    ).rows;
    const google = (
      await db.query(
        'SELECT b.id AS "bindingId",b.mcp_review_label AS folder,b.directory FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id JOIN personal_item_label a ON a.drive_id=d.id AND a.item_id=b.folder_id WHERE d.account_id=$1 AND a.label_id=$2 AND b.mcp_review_label IS NOT NULL',
        [u.id, l.id],
      )
    ).rows;
    return {
      label: l,
      team: team.slice(0, 50),
      moreTeam: team.length > 50,
      googleSvn: google,
      gitlab: await projects(u, true, l.id),
      mailTerms: [l.name, ...l.aliases],
    };
  }
  return {
    catalog,
    probe,
    projects,
    connect,
    discover,
    attach,
    configure,
    remove,
    read,
    implementation,
    inspectCi,
    original,
    authorize,
    context,
  };
}
export function gitlabRoutes(settings: Settings) {
  const svc = gitlab(settings),
    router = express.Router();
  const user = (r: express.Response) => r.locals.user as Actor;
  router.use((_req,res,next) => {
    if (res.locals.user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    next();
  });
  router.get('/', async (_req, res) => res.json(await svc.catalog(user(res))));
  router.post('/probe', async (req, res) =>
    res.json(await svc.probe(req.body?.origin)),
  );
  router.post('/connections', async (req, res) =>
    res.json(await svc.connect(user(res), req.body)),
  );
  router.post('/discover', async (req, res) =>
    res.json(await svc.discover(user(res), req.body)),
  );
  router.post('/projects', async (req, res) =>
    res.json(await svc.attach(user(res), req.body)),
  );
  router.put('/projects/:id', async (req, res) =>
    res.json(
      await svc.configure(user(res), parse(z.uuid(), req.params.id), req.body),
    ),
  );
  router.post('/read', async (req, res) =>
    res.json(await svc.read(user(res), req.body)),
  );
  for (const part of ['projects', 'connections'])
    router.delete('/' + part + '/:id', async (req, res) => {
      await svc.remove(
        user(res),
        parse(z.uuid(), req.params.id),
        part === 'connections',
      );
      res.sendStatus(204);
    });
  return router;
}
