import { core } from './rust-core.js';
import { z } from 'zod';
import { HttpError, nameOf } from './drive-db.js';

const authority = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const graph = 'https://graph.microsoft.com/v1.0';
const scopes = 'offline_access https://graph.microsoft.com/Files.ReadWrite';
const requestedScope=(write:boolean)=>write?scopes:'offline_access https://graph.microsoft.com/Files.Read';
const fields = 'id,name,folder,file,remoteItem,eTag,cTag,webUrl,parentReference,size,createdDateTime,lastModifiedDateTime';
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const oneDrivePreviewLimit = 16 * 1024 ** 2;
export function oneDrivePreviewType(mimeType: string | null) {
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType && imageTypes.has(mimeType)) return 'image';
  return null;
}
export const providerId = z.string().regex(/^[A-Za-z0-9_!][A-Za-z0-9_!.:=-]{0,254}$/);
const itemShape = z.object({
  id: providerId,
  name: z.string(),
  folder: z.object({childCount:z.number().int().min(0).optional()}).nullish(),
  file: z.object({ mimeType: z.string().optional() }).nullish(),
  remoteItem: z.unknown().optional(),
  eTag: z.string().regex(/^(?:W\/)?"[\x21\x23-\x7e]+"$/).nullish().catch(null),
  cTag: z.string().regex(/^(?:W\/)?"[\x21\x23-\x7e]+"$/).nullish().catch(null),
  webUrl: z.string().optional(),
  size: z.number().optional(),
  createdDateTime: z.iso.datetime({ offset: true }).optional(),
  lastModifiedDateTime: z.iso.datetime({ offset: true }).optional(),
  parentReference: z.object({
    id: providerId.optional(), driveId: z.string().nullish(), path: z.string().nullish(),
  }).optional(),
});
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
});
export const oneDriveToken = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expiresAt: z.number(),
  scope: z.string().optional(),
});
export type OneDriveToken = z.infer<typeof oneDriveToken>;

function fail(status: number): never {
  if (core) status=core.onedrive(status);
  if (status === 401 || status === 403)
    throw new HttpError(403, 'OneDrive 권한을 확인하거나 다시 연결하세요.');
  if (status === 404)
    throw new HttpError(404, 'OneDrive 항목을 찾을 수 없습니다.');
  if (status === 409 || status === 412)
    throw new HttpError(409, '같은 이름의 파일이 이미 있습니다.');
  if (status === 429)
    throw new HttpError(429, 'OneDrive 요청이 많습니다. 잠시 후 다시 시도하세요.');
  throw new HttpError(502, 'OneDrive에서 응답을 가져오지 못했습니다.');
}

function item(row: z.infer<typeof itemShape>) {
  return {
    id: row.id,
    name: row.name,
    folder: Boolean(row.folder),
    file: Boolean(row.file),
    remote: row.remoteItem != null,
    version: row.eTag ?? null,
    contentVersion: row.cTag ?? null,
    childCount: row.folder?.childCount ?? null,
    size: row.size ?? null,
    mimeType: row.file?.mimeType ?? null,
    createdAt: row.createdDateTime ?? null,
    modifiedAt: row.lastModifiedDateTime ?? null,
    parentId: row.parentReference?.id ?? null,
    parentDriveId: row.parentReference?.driveId ?? null,
    parentPath: row.parentReference?.path ?? null,
    webUrl: row.webUrl ?? null,
  };
}
export type OneDriveItem = ReturnType<typeof item>;

function drivePathParts(path: string | null) {
  const match = path?.match(/^\/drive\/root:(\/.*)?$/);
  if (!match) return null;
  try {
    const parts = (match[1] ?? '').replace(/\/$/, '').split('/').slice(1).map(part => decodeURIComponent(part));
    if (parts.some(part => !part || part === '.' || part === '..' || /[\/\\]/.test(part))) return null;
    return parts.map(part => part.normalize('NFC').toLowerCase());
  } catch {
    return null;
  }
}

export function outsideOneDriveFolder(item: OneDriveItem, folder: OneDriveItem) {
  if (!folder.folder || folder.remote || !item.parentDriveId || item.parentDriveId !== folder.parentDriveId ||
      item.id === folder.id || item.parentId === folder.id) return false;
  const parentParts = drivePathParts(item.parentPath);
  const folderParts = drivePathParts(folder.parentPath);
  if (!parentParts || !folderParts) return false;
  folderParts.push(folder.name.normalize('NFC').toLowerCase());
  return folderParts.some((part, index) => part !== parentParts[index]);
}

export function safeOneDriveUrl(link: string | null) {
  if (!link || !URL.canParse(link)) return null;
  const url = new URL(link);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /^(?:onedrive\.live\.com|1drv\.ms)$/i.test(url.hostname) ? url.href : null;
}

function isOneDriveMediaHost(hostname: string) {
  return hostname === 'my.microsoftpersonalcontent.com' ||
    /^[a-z0-9-]+-mediap\.svc\.ms$/i.test(hostname) ||
    /\.(?:files\.1drv\.com|storage\.live\.com)$/i.test(hostname);
}

export function oneDrive(
  config: { clientId: string; clientSecret: string; redirectUri: string },
  http: typeof fetch = fetch,
) {
  async function call(url: string, init: RequestInit, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await http(url, { ...init, redirect: 'error', signal: signal ?? AbortSignal.timeout(15000) });
    } catch {
      throw new HttpError(502, 'OneDrive 연결을 확인하세요.');
    }
    if (!response.ok) {
      // Never forward a provider's error payload or credentials to the browser.
      await response.body?.cancel().catch(() => {});
      if (url === authority + '/token' && response.status === 400)
        throw new HttpError(403, 'OneDrive를 다시 연결하세요.');
      fail(response.status);
    }
    try { return await response.json(); }
    catch { throw new HttpError(502, 'OneDrive 응답 형식이 올바르지 않습니다.'); }
  }
  async function exchange(fields: Record<string, string>, previous?: string, write=true): Promise<OneDriveToken> {
    const response = await call(authority + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId, client_secret: config.clientSecret,
        scope: requestedScope(write), redirect_uri: config.redirectUri, ...fields,
      }),
    });
    const parsed = tokenResponse.safeParse(response);
    if (!parsed.success) throw new HttpError(502, 'OneDrive 인증 응답을 확인하세요.');
    const token = parsed.data;
    const refresh = token.refresh_token ?? previous;
    if (!refresh) throw new HttpError(502, 'OneDrive 인증 응답을 확인하세요.');
    return { access: token.access_token, refresh, expiresAt: Date.now() + token.expires_in * 1000, scope:token.scope??requestedScope(write) };
  }
  const nodePath = (id: string | null) =>
    id ? '/me/drive/items/' + encodeURIComponent(id) : '/me/drive/root';
  const request = (path: string, token: string, signal: AbortSignal, init: RequestInit = {}) =>
    call(graph + path, { ...init, headers: { ...init.headers, Authorization: 'Bearer ' + token } }, signal);
  async function fetchContent(path: string, token: string, signal: AbortSignal) {
    try {
      let response = await http(graph + path, {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal,
      });
      if (response.status === 302) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get('location');
        const url = location && URL.canParse(location) ? new URL(location) : null;
        if (!url || url.protocol !== 'https:' || url.port || url.username || url.password ||
            !isOneDriveMediaHost(url.hostname))
          throw new HttpError(502, 'OneDrive 미리보기를 열 수 없습니다.');
        response = await http(url, { redirect: 'error', signal });
      }
      if (response.ok && response.body) return response;
      await response.body?.cancel().catch(() => {});
      fail(response.status);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'OneDrive 미리보기를 열 수 없습니다.');
    }
  }
  async function items(path: string, token: string, signal: AbortSignal) {
    const result = z.object({ value: z.array(itemShape), '@odata.nextLink': z.string().optional() })
      .safeParse(await request(path, token, signal));
    if (!result.success) throw new HttpError(502, 'OneDrive 목록을 읽을 수 없습니다.');
    const next = result.data['@odata.nextLink'];
    const url = next && URL.canParse(next) ? new URL(next) : null;
    const cursor = url?.origin === 'https://graph.microsoft.com'
      ? (url.searchParams.get('$skiptoken') ?? url.searchParams.get('$skipToken')) : null;
    return { entries: result.data.value.map(item), cursor };
  }
  return {
    authorize(state: string, challenge: string,write=true) {
      return authority + '/authorize?' + new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
        response_mode: 'query', scope: requestedScope(write), state,
        code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
      });
    },
    exchange(code: string, verifier: string,write=true) {
      return exchange({ grant_type: 'authorization_code', code, code_verifier: verifier },undefined,write);
    },
    refresh(token: string,write=true) {
      return exchange({ grant_type: 'refresh_token', refresh_token: token }, token,write);
    },
    async personalDriveId(token: string, signal: AbortSignal) {
      const result = z.object({id:z.string(), driveType:z.string()}).safeParse(
        await request('/me/drive?$select=id,driveType', token, signal),
      );
      return result.success && result.data.driveType === 'personal' ? result.data.id : null;
    },
    async isInRecycleBin(token: string, id: string, signal: AbortSignal) {
      const path = nodePath(id) + '?includeDeletedItems=true&$select=id,deleted';
      const result = z.object({id:providerId, deleted:z.object({}).nullish()})
        .safeParse(await request(path, token, signal));
      if (!result.success || result.data.id !== id)
        throw new HttpError(502, 'OneDrive 항목의 삭제 상태를 확인할 수 없습니다.');
      return result.data.deleted != null;
    },
    async trashItem(token: string, id: string, version: string, signal: AbortSignal) {
      let response: Response;
      try {
        response = await http(graph + nodePath(id), {
          method:'DELETE', headers:{Authorization:'Bearer ' + token, 'If-Match':version}, redirect:'error', signal,
        });
      } catch {
        throw new HttpError(502, 'OneDrive 휴지통 이동 결과를 확인할 수 없습니다.');
      }
      await response.body?.cancel().catch(() => {});
      if (response.status === 204) return;
      if (response.status === 412) throw new HttpError(409, 'OneDrive 항목이 변경됐습니다. 다시 선택하세요.');
      fail(response.status);
    },
    async get(token: string, id: string | null, signal: AbortSignal) {
      const result = itemShape.safeParse(await request(nodePath(id) + '?$select=' + fields, token, signal));
      if (!result.success) throw new HttpError(502, 'OneDrive 항목을 읽을 수 없습니다.');
      return item(result.data);
    },
    list(token: string, id: string, cursor: string | undefined, signal: AbortSignal) {
      const query = new URLSearchParams({ '$select': fields, '$top': '60' });
      if (cursor) query.set('$skiptoken', cursor);
      return items(nodePath(id) + '/children?' + query, token, signal);
    },
    search(token: string, root: string, question: string, signal: AbortSignal) {
      // Escape the OData string literal, then encode the query as one argument.
      const escaped = encodeURIComponent(question.replaceAll("'", "''")).replaceAll("'", '%27');
      return items(nodePath(root) + "/search(q='" + escaped + "')?$top=20&$select=" + fields, token, signal);
    },
    async thumbnail(token: string, id: string, medium: boolean, signal: AbortSignal) {
      const response = await fetchContent(nodePath(id) + '/thumbnails/0/' + (medium ? 'medium' : 'small') + '/content', token, signal);
      const type = response.headers.get('content-type')?.split(';')[0] ?? '';
      if (imageTypes.has(type)) return response;
      await response.body?.cancel().catch(() => {});
      throw new HttpError(404, '표시할 OneDrive 썸네일이 없습니다.');
    },
    content(token: string, id: string, signal: AbortSignal) {
      return fetchContent(nodePath(id) + '/content', token, signal);
    },
    async changeFile(token:string,id:string,version:string,change:{name:string}|{parentReference:{id:string}},signal:AbortSignal){
      const data=await request(nodePath(id),token,signal,{method:'PATCH',
        headers:{'Content-Type':'application/json','If-Match':version},
        body:JSON.stringify(change)});
      if(!data || data.id!==id)throw new HttpError(502,'OneDrive 변경 결과를 확인할 수 없습니다.');
    },
    async createFolder(token: string, parent: string, filename: unknown, signal: AbortSignal) {
      const name = nameOf(filename);
      if (/["*:<>?|]/.test(name) || name.endsWith('.'))
        throw new HttpError(400, 'OneDrive에 사용할 수 있는 폴더 이름을 입력하세요.');
      const result = itemShape.safeParse(await request(nodePath(parent) + '/children', token, signal, {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name, folder:{}, '@microsoft.graph.conflictBehavior':'fail'}),
      }));
      if (!result.success || !result.data.folder) throw new HttpError(502, 'OneDrive 폴더 생성 결과를 확인할 수 없습니다.');
      return item(result.data);
    },
    async replaceContent(token:string,id:string,version:string,bytes:Buffer,signal:AbortSignal){
      const result=itemShape.safeParse(await request(nodePath(id)+'/content',token,signal,{
        method:'PUT',headers:{'Content-Type':'application/octet-stream','If-Match':version},body:new Uint8Array(bytes)
      }));
      if(!result.success||result.data.id!==id)throw new HttpError(502,'OneDrive 변경 결과를 확인하세요.');
      return item(result.data);
    },
    async upload(token: string, parent: string, filename: unknown, bytes: Buffer, signal: AbortSignal) {
      const name = nameOf(filename);
      if (/["*:<>?|]/.test(name) || name.endsWith('.'))
        throw new HttpError(400, 'OneDrive에 사용할 수 있는 파일 이름을 입력하세요.');
      const result = itemShape.safeParse(await request(
        nodePath(parent) + ':/' + encodeURIComponent(name) + ':/content?@microsoft.graph.conflictBehavior=fail',
        token, signal, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(bytes),
        },
      ));
      if (!result.success) throw new HttpError(502, 'OneDrive 업로드 결과를 확인할 수 없습니다.');
      return item(result.data);
    },
  };
}
