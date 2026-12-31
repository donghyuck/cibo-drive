import {ignoreMatcher} from './google-ignore.js';
import { scanInventory } from './inventory-queue.js';
import type { DriveItem } from './google-svn-compare.js';
import { z } from 'zod';
import { HttpError } from './drive-db.js';

export const writeScope = 'https://www.googleapis.com/auth/drive';
export const appScope='https://www.googleapis.com/auth/drive.file';
const scope = 'https://www.googleapis.com/auth/drive.readonly';
const folder = 'application/vnd.google-apps.folder';
const shortcut = 'application/vnd.google-apps.shortcut';
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const fields =
  'id,name,appProperties,mimeType,parents,trashed,createdTime,modifiedTime,size,version,sha256Checksum,capabilities(canListChildren,canDownload,canEdit,canAddChildren,canRename,canTrash)';
const item = z.object({
  id,
  name: z.string().min(1),
  appProperties: z.object({cibo:z.string().optional()}).optional(),
  mimeType: z.string(),
  parents: z.array(id).optional(),
  trashed: z.literal(false),
  createdTime: z.string().optional(),
  modifiedTime: z.string().optional(),
  size: z.string().optional(),
  version: z.string().optional(),
  sha256Checksum: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  capabilities: z
    .object({
      canListChildren: z.boolean().optional(),
      canAddChildren: z.boolean().optional(),
      canRename: z.boolean().optional(),
      canTrash: z.boolean().optional(),
      canDownload: z.boolean().optional(),
      canEdit: z.boolean().optional(),
    })
    .optional(),
});
type File = z.infer<typeof item>;
const changeToken = z.string().min(1).max(4096);
const changePage = z.object({
  nextPageToken: changeToken.optional(),
  newStartPageToken: changeToken.optional(),
  changes: z.array(
    z.object({
      fileId: id,
      removed: z.boolean().optional(),
      file: z.object({ parents: z.array(id).optional() }).optional(),
    }),
  ),
});
export type DriveCheckpoint = {
  token: string;
  folders: Map<string, { path: string; items: DriveItem[] }>;
};
export type DriveScan = {
  ignore?: (path: string, folder: boolean) => boolean;
  previous?: DriveCheckpoint;
  next?: DriveCheckpoint;
};
const page = z.object({
  files: z.array(item),
  nextPageToken: z.string().optional(),
  incompleteSearch: z.boolean().optional(),
});
export const googleToken = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expiresAt: z.number(),
  refreshExpiresAt: z.number().optional(),
  scope: z.enum([scope, writeScope, appScope]), appRoot:id.optional(),
});
const reconnect = () =>
  new HttpError(
    409,
    'Google Drive 인증이 만료되었습니다. 플러그인에서 다시 연결하세요.',
  );
const denied = () => new HttpError(403, 'Google Drive 접근 권한을 확인하세요.');
const invalid = () =>
  new HttpError(502, 'Google Drive 응답을 확인할 수 없습니다.');
const missing = () =>
  new HttpError(404, '연결한 Google Drive 폴더에서 항목을 찾을 수 없습니다.');
function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const value = schema.safeParse(data);
  if (!value.success) throw invalid();
  return value.data;
}
export function googleId(raw: unknown) {
  const value = id.safeParse(raw);
  if (!value.success)
    throw new HttpError(400, 'Google Drive 항목을 확인하세요.');
  return value.data;
}
function publicItem(f: File) {
  const isFolder = f.mimeType === folder;
  return {
    id: f.id,
    name: f.name,
    folder: isFolder,
    mimeType: f.mimeType,
    size:
      !isFolder && f.size && Number.isSafeInteger(Number(f.size))
        ? Number(f.size)
        : null,
    createdAt: f.createdTime ?? null,
    modifiedAt: f.modifiedTime ?? null,
    preview: null,
    available:
      f.mimeType !== shortcut &&
      (!isFolder || f.capabilities?.canListChildren === true),
    downloadable: f.capabilities?.canDownload === true,
    // Account capabilities do not grant Cibo permission to write.
    trashVersion: !isFolder && f.version ? '"'+f.version+'"' : null,
    canRename: !isFolder && f.capabilities?.canRename === true,
    canTrash: !isFolder && f.capabilities?.canTrash === true,
    appOwner:f.appProperties?.cibo,
    editableAtSource: f.capabilities?.canEdit === true,
  };
}

export function googleDrive(
  clientId: string,
  clientSecret: string,
  redirectUri: string,
  request: typeof fetch = fetch,
) {
  async function call(url: string, init: RequestInit) {
    let response;
    try {
      response = await request(url, {
        ...init,
        redirect: 'error',
        signal: init.signal ?? AbortSignal.timeout(12000),
      });
    } catch {
      throw invalid();
    }
    if (
      response.status === 400 &&
      url === 'https://oauth2.googleapis.com/token'
    ) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (body?.error === 'invalid_grant') throw reconnect();
      throw invalid();
    }
    if (response.status === 401) throw reconnect();
    if (response.status === 403) throw denied();
    if (response.status === 404) throw missing();
    if (response.status === 429)
      throw new HttpError(
        429,
        'Google Drive 요청이 많습니다. 잠시 후 다시 시도하세요.',
      );
    if (!response.ok) throw invalid();
    return response.json().catch(() => {
      throw invalid();
    }) as Promise<unknown>;
  }
  async function token(values: Record<string, string>, requested = scope) {
    const data = await call('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        ...values,
      }),
    });
    const result = parse(
      z.object({
        access_token: z.string(),
        expires_in: z.number().positive(),
        refresh_token: z.string().optional(),
        refresh_token_expires_in: z.number().positive().optional(),
        scope: z.string().optional(),
      }),
      data,
    );
    const granted = result.scope ?? (values.refresh_token ? requested : '');
    if(requested===appScope && granted.trim()!==appScope)throw denied();
    if (!granted.split(/\s+/).includes(requested)) throw denied();
    return parse(googleToken, {
      access: result.access_token,
      refresh: result.refresh_token ?? values.refresh_token,
      expiresAt: Date.now() + result.expires_in * 1000,
      refreshExpiresAt:result.refresh_token_expires_in===undefined?undefined:Date.now()+result.refresh_token_expires_in*1000,
      scope: requested,
    });
  }
  function browser(access: string, signal = AbortSignal.timeout(20000)) {
    const get = (path: string, params: Record<string, string>) =>
      call(
        'https://www.googleapis.com/drive/v3/files' +
          path +
          '?' +
          new URLSearchParams(params),
        { headers: { Authorization: 'Bearer ' + access }, signal },
      );
    async function metadata(fileId: string) {
      const value = parse(item, await get('/' + googleId(fileId), { fields }));
      if (fileId !== 'root' && value.id !== fileId) throw missing();
      return value;
    }
    async function within(root: string, fileId: string) {
      const chain: File[] = [];
      const visited = new Set<string>();
      let current = fileId;
      while (chain.length < 64 && !visited.has(current)) {
        visited.add(current);
        const f = await metadata(current);
        if (f.mimeType === shortcut || (chain.length && f.mimeType !== folder))
          throw missing();
        chain.unshift(f);
        if (f.id === root) return chain;
        if (f.parents?.length !== 1) break;
        current = f.parents[0];
      }
      throw missing();
    }
    async function children(
      parent: string,
      selecting: boolean,
      cursor?: string,
      query = '',
    ) {
      const safe = query.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
      const q =
        "'" +
        googleId(parent) +
        "' in parents and trashed=false" +
        (selecting ? " and mimeType='" + folder + "'" : '') +
        (query ? " and name contains '" + safe + "'" : '');
      const result = parse(
        page,
        await get('', {
          q,
          spaces: 'drive',
          pageSize: '100',
          orderBy: 'folder,name_natural',
          fields: 'nextPageToken,incompleteSearch,files(' + fields + ')',
          ...(cursor ? { pageToken: cursor } : {}),
        }),
      );
      if (
        result.incompleteSearch ||
        (cursor && result.nextPageToken === cursor)
      )
        throw new HttpError(
          502,
          'Google Drive 목록이 완전하지 않습니다. 다시 확인하세요.',
        );
      for (const f of result.files)
        if (
          f.parents?.length !== 1 ||
          f.parents[0] !== parent ||
          (selecting && f.mimeType !== folder)
        )
          throw invalid();
      return result;
    }
    // The feed is account-wide. Ask only for IDs and parents; retrieve names
    // and content metadata exclusively via the scoped children traversal.
    async function changes(fileId: string, previous?: DriveCheckpoint) {
      const read = (suffix: string, params: Record<string, string>) =>
        call(
          'https://www.googleapis.com/drive/v3/changes' +
            suffix +
            '?' +
            new URLSearchParams(params),
          { headers: { Authorization: 'Bearer ' + access }, signal },
        );
      const dirty = new Set<string>();
      if (!previous) {
        const { startPageToken } = parse(
          z.object({ startPageToken: changeToken }),
          await read('/startPageToken', { fields: 'startPageToken' }),
        );
        return { token: startPageToken, dirty, full: true };
      }
      const parents = new Map<string, string>();
      for (const [folderId, entry] of previous.folders)
        for (const child of entry.items) parents.set(child.id, folderId);
      let token = previous.token,
        full = false;
      const visited = new Set<string>();
      for (let n = 0; n < 10; n++) {
        if (visited.has(token)) throw invalid();
        visited.add(token);
        const batch = parse(
          changePage,
          await read('', {
            pageToken: token,
            spaces: 'drive',
            includeRemoved: 'true',
            pageSize: '100',
            fields:
              'nextPageToken,newStartPageToken,changes(fileId,removed,file(parents))',
          }),
        );
        for (const change of batch.changes) {
          const oldParent = parents.get(change.fileId);
          if (change.fileId === fileId || previous.folders.has(change.fileId))
            full = true;
          if (oldParent) dirty.add(oldParent);
          for (const parent of change.file?.parents ?? [])
            if (previous.folders.has(parent)) dirty.add(parent);
          if (!change.removed && !change.file?.parents?.length) full = true;
        }
        if (!batch.nextPageToken && batch.newStartPageToken)
          return { token: batch.newStartPageToken, dirty, full };
        if (!batch.nextPageToken || batch.newStartPageToken) throw invalid();
        token = batch.nextPageToken;
      }
      throw invalid();
    }
    return {
      async copySource(root:string,id:string){
        const chain=await within(root,id);
        const f=chain.at(-1)!;
        if(chain.length<2||!f.capabilities?.canDownload||!f.version||f.mimeType.startsWith('application/vnd.google-apps.')||chain.some(v=>v.trashed))throw denied();
        return {size:Number(f.size),version:f.version,name:f.name};
      },
      async labelTrail(root:string,fileId:string){
        const chain=await within(root,fileId);
        if(chain.some(f=>f.mimeType===folder&&!f.capabilities?.canListChildren))throw denied();
        return chain.map(f=>f.id);
      },
      async requireFileChange(root:string,fileId:string,trash:boolean) {
        const chain=await within(root,fileId);
        const item=chain.at(-1)!;
        if(chain.length<2 || item.mimeType===folder || !item.version ||
           !(trash?item.capabilities?.canTrash:item.capabilities?.canRename)) throw denied();
        return {parent:chain.at(-2)!.id,version:item.version,appOwner:item.appProperties?.cibo,rootOwner:chain[0].appProperties?.cibo};
      },
      async requireWritableFolder(root: string, fileId: string) {
        const target = (await within(root, fileId)).at(-1)!;
        if (target.mimeType !== folder || !target.capabilities?.canListChildren ||
            !target.capabilities.canAddChildren) throw denied();
      },
      async folderTrail(root: string, fileId: string) {
        const chain = await within(root, fileId);
        const item = chain.at(-1)!;
        if (item.mimeType !== folder || !item.capabilities?.canListChildren)
          throw denied();
        return chain.map(({id,name})=>({id,name}));
      },
      async folderLabel(root: string, fileId: string) {
        const item = (await within(root, fileId)).at(-1)!;
        if (item.mimeType !== folder || !item.capabilities?.canListChildren)
          throw denied();
        return item.name;
      },
      async validateDirectory(root: string, fileId: string, expected: string) {
        const chain = await within(root, fileId);
        const f = chain.at(-1)!;
        const actual = chain
          .slice(1)
          .map((f) => f.name.normalize('NFC') + '/')
          .join('');
        if (
          f.mimeType !== folder ||
          !f.capabilities?.canListChildren ||
          actual !== expected
        )
          throw missing();
      },
      async ancestry(root: string, fileId: string) {
        const chain = await within(root, fileId);
        const f = chain.at(-1)!;
        if (f.mimeType !== folder || !f.capabilities?.canListChildren)
          throw denied();
        return chain.map((item) => item.id);
      },
      async workbook(root:string,folderId:string,fileId:string,ignore:string[]){
        const chain=await within(root,fileId);
        const at=chain.findIndex(v=>v.id===folderId);
        const file=chain.at(-1)!;
        if(at<0||at===chain.length-1||!file.version||!file.capabilities?.canDownload||
            !/\.xlsx$/i.test(file.name)||file.mimeType!=='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'||
            !file.size||Number(file.size)>16*1024*1024)throw denied();
        const excluded=ignoreMatcher(ignore);
        let path='';
        for(const part of chain.slice(at+1)){
          path+=(path?'/':'')+part.name;
          if(excluded(path,part.mimeType===folder)||part.name.includes('/'))throw denied();
        }
        return {id:file.id,path,version:file.version,size:Number(file.size),checksum:file.sha256Checksum};
      },
      async inventory(root: string, fileId: string, scanState?: DriveScan) {
        const [chain, delta] = await Promise.all([
          within(root, fileId),
          scanState
            ? changes(fileId, scanState.previous).catch((error) => {
                if (
                  signal.aborted ||
                  (error instanceof HttpError &&
                    [403, 409, 429].includes(error.status))
                )
                  throw error;
                return null;
              })
            : null,
        ]);
        const folders: DriveCheckpoint['folders'] = new Map();
        if (
          chain.at(-1)?.mimeType !== folder ||
          !chain.at(-1)?.capabilities?.canListChildren
        )
          throw denied();
        const queue = [{ id: fileId, path: '', depth: 0 }],
          seen = new Set([fileId]);
        const files: DriveItem[] = [];
        let pages = 0;
        // Work through siblings concurrently; each folder's pages stay ordered.
        async function scan(current: (typeof queue)[number]) {
          const saved = scanState?.previous?.folders.get(current.id);
          if (
            delta &&
            !delta.full &&
            !delta.dirty.has(current.id) &&
            saved?.path === current.path
          ) {
            folders.set(current.id, saved);
            for (const item of saved.items) {
              if (seen.has(item.id) || files.length >= 1000) throw invalid();
              seen.add(item.id);
              files.push(item);
              if (item.folder && !item.reason)
                queue.push({
                  id: item.id,
                  path: item.path,
                  depth: current.depth + 1,
                });
            }
            return;
          }
          const entries: DriveItem[] = [];
          folders.set(current.id, { path: current.path, items: entries });
          let cursor: string | undefined;
          const cursors = new Set<string>();
          do {
            if (++pages > 1200) throw invalid();
            const result = await children(current.id, false, cursor);
            for (const f of result.files) {
              if (f.name.startsWith('.')) continue;
              if (seen.has(f.id)) throw invalid();
              seen.add(f.id);
              const isFolder = f.mimeType === folder;
              const invalidName = /[\\/\x00-\x1f%]/.test(f.name);
              const path =
                (current.path ? current.path + '/' : '') +
                f.name.replaceAll('/', '／');
              if (scanState?.ignore?.(path, isFolder)) continue;
              if (
                files.length >= 1000 ||
                current.depth >= 24 ||
                path.length > 2048
              )
                throw new HttpError(
                  413,
                  '더 작은 Google Drive 폴더를 선택하세요 (최대 1,000개 항목).',
                );
              const reason = invalidName
                ? 'SVN 경로로 사용할 수 없는 이름'
                : f.mimeType === shortcut
                  ? '바로가기 제외'
                  : isFolder
                    ? !f.capabilities?.canListChildren
                      ? '폴더 접근 제한'
                      : undefined
                    : f.mimeType.startsWith('application/vnd.google-apps.')
                      ? 'Google 문서 변환 미지원'
                      : !f.capabilities?.canDownload
                        ? '다운로드 권한 확인 필요'
                        : undefined;
              files.push({
                id: f.id,
                path,
                folder: isFolder,
                hash: f.sha256Checksum?.toLowerCase(),
                version: f.version,
                mimeType: f.mimeType,
                size: publicItem(f).size,
                reason,
              });
              entries.push(files[files.length - 1]);
              if (isFolder && !reason)
                queue.push({ id: f.id, path, depth: current.depth + 1 });
            }
            cursor = result.nextPageToken;
            if (cursor && cursors.has(cursor)) throw invalid();
            if (cursor) cursors.add(cursor);
          } while (cursor);
        }
        await scanInventory(queue, 4, scan);
        if (scanState)
          scanState.next = delta ? { token: delta.token, folders } : undefined;
        return files.sort((a, b) => a.id.localeCompare(b.id));
      },
      async root() {
        return (await metadata('root')).id;
      },
      async folder(
        root: string,
        fileId: string,
        selecting: boolean,
        cursor?: string,
        query?: string,
        onAuthorized?: () => void,
      ) {
        const chain = await within(root, fileId);
        const current = chain.at(-1)!;
        if (
          current.mimeType !== folder ||
          !current.capabilities?.canListChildren
        )
          throw denied();
        onAuthorized?.();
        const result = await children(fileId, selecting, cursor, query);
        // A folder can be moved out of the selected root during the listing.
        if (fileId !== root) await within(root, fileId);
        return {
          canAddChildren: current.capabilities?.canAddChildren === true,
          current: publicItem(current),
          trail: chain.map((f) => ({ id: f.id, name: f.name })),
          entries: result.files.map(publicItem),
          cursor: result.nextPageToken ?? null,
        };
      },
      async choose(fileId: string) {
        const root = (await metadata('root')).id;
        const f = (await within(root, fileId)).at(-1)!;
        if (
          root === f.id ||
          f.mimeType !== folder ||
          !f.capabilities?.canListChildren
        )
          throw denied();
        return { id: f.id, name: f.name };
      },
      async open(root: string, fileId: string) {
        const f = (await within(root, fileId)).at(-1)!;
        if (f.mimeType === folder) throw missing();
        return 'https://drive.google.com/open?id=' + encodeURIComponent(f.id);
      },
    };
  }
  return {
    browser,
    authorize(state: string, challenge: string, write:boolean|'app' = false) {
      return (
        'https://accounts.google.com/o/oauth2/v2/auth?' +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: write==='app'?appScope:write ? writeScope : scope,
          state,
          code_challenge_method: 'S256',
          code_challenge: challenge,
          access_type: 'offline',
          prompt: 'select_account consent',
        })
      );
    },
    exchange: (code: string, verifier: string, write:boolean|'app' = false) =>
      token(
        {
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        },
        write==='app'?appScope:write ? writeScope : scope,
      ),
    refresh: (refresh_token: string, requested = scope) =>
      token({ grant_type: 'refresh_token', refresh_token }, requested),
    async identity(access: string) {
      const result = await call(
        'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)',
        {
          headers: { Authorization: 'Bearer ' + access },
          signal: AbortSignal.timeout(12000),
        },
      );
      return parse(
        z.object({ user: z.object({ permissionId: z.string().min(1) }) }),
        result,
      ).user.permissionId;
    },
  };
}
