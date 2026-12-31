import { z } from 'zod';
import { HttpError, nameOf } from './drive-db.js';
export const missing = () =>
  new HttpError(404, '연결한 MYBOX 폴더에서 항목을 찾을 수 없습니다.');
const invalid = () => new HttpError(502, 'MYBOX 응답을 확인할 수 없습니다.');
const id = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-zA-Z0-9_+=/-]+$/);
export function resource(value: unknown) {
  const parsed = id.safeParse(value);
  if (!parsed.success) throw missing();
  return parsed.data;
}
const shape = z.object({
  resourceId: id,
  parentId: z.string(),
  name: z.string().min(1),
  type: z.enum(['folder', 'file']),
  size: z.number().nonnegative().optional(),
  modifiedAt: z.string().optional(),
  createdAt: z.string().optional(),
});
const list = z.object({
  resources: z.array(shape).default([]),
  responseMetaData: z.object({ nextCursor: z.string().nullish() }).optional(),
});
function entry(raw: z.infer<typeof shape>) {
  const folder = raw.type === 'folder';
  const type: Record<string, string> = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    txt: 'text/plain',
    md: 'text/plain',
    csv: 'text/plain',
  };
  const ext = raw.name.split('.').pop()!.toLowerCase();
  const mimeType = Object.hasOwn(type, ext)
    ? type[ext]
    : 'application/octet-stream';
  const preview =
    folder || raw.size === undefined || raw.size > 16 * 1024 ** 2
      ? null
      : mimeType.startsWith('image/')
        ? 'image'
        : ext === 'pdf' || ext === 'docx'
          ? ext
          : mimeType === 'text/plain' && raw.size <= 1024 ** 2
            ? 'text'
            : null;
  return {
    id: raw.resourceId,
    parentId: raw.parentId,
    name: raw.name,
    folder,
    size: folder ? null : (raw.size ?? null),
    createdAt: raw.createdAt ?? null,
    modifiedAt: raw.modifiedAt ?? null,
    mimeType,
    preview,
  };
}
type Entry = ReturnType<typeof entry>;
const segment = (v: string) => encodeURIComponent(resource(v));
const max = 16 * 1024 ** 2;
// Share a rolling search budget across requests from the same connection.
const windows = new Map<string, number[]>();
function reserveSearch(key: string) {
  const now = Date.now();
  for (const [id, times] of windows)
    if (times.at(-1)! <= now - 60000) windows.delete(id);
  const current = (windows.get(key) ?? []).filter((time) => time > now - 60000);
  if (current.length >= 30)
    throw new HttpError(
      429,
      'MYBOX 검색은 분당 30회까지 가능합니다. 잠시 후 다시 시도하세요.',
    );
  windows.set(key, [...current, now]);
}
export function myboxClient(
  token: string,
  request: typeof fetch = fetch,
  connection?: string,
) {
  async function send(url: string, init: RequestInit) {
    try {
      const r = await request(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(45000),
      });
      if (r.ok) return r;
      await r.body?.cancel();
      if (r.status === 401 || r.status === 403)
        throw new HttpError(
          403,
          'MYBOX 토큰의 유효기간과 계정 권한을 확인하세요.',
        );
      if (r.status === 404) throw missing();
      if (r.status === 409)
        throw new HttpError(
          409,
          '같은 이름의 항목이 있습니다. 다른 이름을 사용하세요.',
        );
      if (r.status === 429)
        throw new HttpError(
          429,
          'MYBOX 호출 한도에 도달했습니다. 잠시 후 다시 시도하세요.',
        );
      throw invalid();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(
        502,
        'MYBOX 연결을 확인하세요. 전송 중이었다면 저장 여부를 먼저 확인하세요.',
      );
    }
  }
  async function api<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: object,
  ): Promise<T> {
    const res = await send('https://open-api.mybox.naver.com/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = schema.safeParse(await res.json().catch(() => null));
    if (!result.success) throw invalid();
    return result.data;
  }
  function transfer(value: string) {
    const url = URL.parse(value);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !['.naver.com', '.pstatic.net', '.naver.net'].some((end) =>
        url.hostname.endsWith(end),
      )
    )
      throw invalid();
    return url.href;
  }
  const cache = new Map<string, Promise<Entry>>();
  async function get(key: string) {
    if (!cache.has(key))
      cache.set(
        key,
        api('drive/resources/' + segment(key), shape).then((raw) => {
          if (raw.resourceId !== key) throw missing();
          return entry(raw);
        }),
      );
    return cache.get(key)!;
  }
  async function trail(root: string, item: string) {
    const rows: Entry[] = [];
    let current = await get(item);
    for (let n = 0; n < 64; n++) {
      if (rows.some((row) => row.id === current.id)) throw missing();
      rows.unshift(current);
      if (current.id === root) {
        if (!current.folder) throw missing();
        return rows;
      }
      current = await get(current.parentId);
      if (!current.folder) throw missing();
    }
    throw missing();
  }
  async function children(folder?: string, cursor?: string) {
    const query = new URLSearchParams({ count: '200' });
    if (cursor) query.set('cursor', cursor);
    const data = await api(
      (folder
        ? 'drive/folders/' + segment(folder) + '/resources'
        : 'drive/resources') +
        '?' +
        query,
      list,
    );
    if (folder && data.resources.some((r) => r.parentId !== folder))
      throw invalid();
    return {
      entries: data.resources.map(entry),
      cursor: data.responseMetaData?.nextCursor || null,
    };
  }
  async function search(root: string, q: string, cursor?: string) {
    if (connection) reserveSearch(connection);
    const current = await get(root);
    const top = await children();
    const topId = top.entries[0]?.parentId;
    if (topId === undefined) throw missing();
    const path = [current.name];
    let parent = current.parentId;
    while (parent !== topId) {
      if (path.length > 64) throw missing();
      const row = await get(parent);
      path.unshift(row.name);
      parent = row.parentId;
    }
    const query = new URLSearchParams({
      q,
      parentPath: '/' + path.join('/') + '/',
      count: '20',
    });
    if (cursor) query.set('cursor', cursor);
    const data = await api(
      'search/resources/files?' + query,
      z.object({
        resources: z.array(z.object({ resourceId: id })).default([]),
        responseMetaData: z
          .object({ nextCursor: z.string().nullish() })
          .optional(),
      }),
    );
    const entries: Entry[] = [];
    for (const hit of data.resources) {
      try {
        const rows = await trail(root, hit.resourceId);
        if (!rows.at(-1)!.folder) entries.push(rows.at(-1)!);
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
      }
    }
    return { entries, cursor: data.responseMetaData?.nextCursor || null };
  }
  async function download(file: Entry, limit = max) {
    if (file.folder) throw missing();
    if (file.size === null || file.size > limit)
      throw new HttpError(413, '파일이 읽기 한도를 초과합니다.');
    const { downloadUrl } = await api(
      'drive/files/' + segment(file.id) + '/download',
      z.object({ downloadUrl: z.string() }),
    );
    const response = await send(transfer(downloadUrl), {});
    if (!response.body) throw invalid();
    const output = Buffer.alloc(file.size);
    let offset = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      if (offset + chunk.length > output.length) throw invalid();
      output.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== file.size) throw invalid();
    return output;
  }
  async function create(
    parentId: string,
    name: string,
    bytes: Buffer | undefined,
    check: () => Promise<void>,
    isOverwrite=false,
  ) {
    const fileName = nameOf(name);
    if (!bytes) {
      await check();
      await api('drive/folders', z.object({}), {
        parentId,
        folderName: fileName,
      });
      return;
    }
    if (!bytes.length || bytes.length > max)
      throw new HttpError(400, '1바이트 이상 16 MiB 이하 파일을 선택하세요.');
    const { uploadUrl } = await api(
      'drive/files',
      z.object({ uploadUrl: z.string() }),
      { parentId, fileName, fileSize: bytes.length, isOverwrite },
    );
    const data = new FormData();
    data.set('Filedata', new Blob([new Uint8Array(bytes)]), fileName);
    await check();
    const r = await send(transfer(uploadUrl), { method: 'POST', body: data });
    await r.body?.cancel();
  }
  return {
    get,
    trail,
    children,
    search,
    download,
    create,
    async rename(item:string,name:string){
      await api('drive/resources/'+segment(item)+'/rename',z.object({}),{name:nameOf(name)});
    },
    async trash(item:string){
      const response=await send('https://open-api.mybox.naver.com/v1/drive/resources/'+segment(item),{
        method:'DELETE',headers:{Authorization:'Bearer '+token},
      });
      await response.body?.cancel();
    },
    verify: () => api('drive/storage', z.object({ quotaBytes: z.number() })),
  };
}
