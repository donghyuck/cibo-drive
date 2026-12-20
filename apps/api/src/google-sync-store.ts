import { maxFileBytes } from './svn-pull-source.js';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from './drive-db.js';
import { googleId } from './google-drive.js';

export const folderMime = 'application/vnd.google-apps.folder';
const base = 'https://www.googleapis.com/drive/v3/files';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const fields =
  'id,name,mimeType,parents,trashed,version,sha256Checksum,ownedByMe,shared,capabilities(canEdit,canAddChildren,canCopy,canMoveItemWithinDrive),appProperties';
export const sha = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
export type Stored = {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  version: string;
  sha256Checksum?: string;
  shared?: boolean;
  ownedByMe?: boolean;
  trashed?: boolean;
  etag?: string;
  capabilities?: {
    canEdit?: boolean;
    canCopy?: boolean;
    canAddChildren?: boolean;
    canMoveItemWithinDrive?: boolean;
  };
  appProperties?: Record<string, string>;
};
export const changed = () =>
  new HttpError(409, '원본 또는 대상 경로가 변경되었습니다. 다시 비교하세요.');
export const deny = () =>
  new HttpError(403, 'Google Drive 폴더 또는 파일 권한을 확인하세요.');
export function googleSyncStore(
  access: string,
  signal: AbortSignal,
  request = fetch,
) {
  async function send(
    url: string,
    method = 'GET',
    body?: string | Uint8Array,
    headers: Record<string, string> = {},
  ) {
    const response = await request(url, {
      method,
      signal,
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + access, ...headers },
      body: body as BodyInit,
    });
    if (response.status === 412 || response.status === 409) throw changed();
    if ([401, 403, 404].includes(response.status)) throw deny();
    if (!response.ok)
      throw new HttpError(
        502,
        'Google Drive 작업을 확인할 수 없습니다. 다시 비교하세요.',
      );
    return response;
  }
  async function metadata(r: Response) {
    const value = (await r.json()) as Stored;
    googleId(value.id);
    if (value.trashed || !value.version || !value.name) throw changed();
    return { ...value, etag: r.headers.get('etag') ?? undefined };
  }
  const query = (args: Record<string, string> = {}) =>
    '?' + new URLSearchParams({ fields, ...args });
  async function get(id: string) {
    const file = await metadata(
      await send(base + '/' + googleId(id) + query()),
    );
    if (id !== 'root' && file.id !== id) throw changed();
    return file;
  }
  async function find(parent: string, name: string) {
    const q =
      "'" +
      googleId(parent) +
      "' in parents and trashed=false and name='" +
      name.replaceAll('\\', '\\\\').replaceAll("'", "\\'") +
      "'";
    const r = await send(
      base +
        '?' +
        new URLSearchParams({
          q,
          spaces: 'drive',
          fields: 'files(id),nextPageToken,incompleteSearch',
          pageSize: '2',
        }),
    );
    const list = (await r.json()) as {
      files: { id: string }[];
      incompleteSearch?: boolean;
      nextPageToken?: string;
    };
    if (list.incompleteSearch || list.nextPageToken || list.files.length > 1)
      throw changed();
    return list.files[0]?.id;
  }
  async function create(
    parent: string,
    name: string,
    bytes?: Buffer,
    source?: string,
    tag?: string,
  ) {
    const meta = {
      name,
      parents: [googleId(parent)],
      ...(tag ? { appProperties: { ciboBackup: tag } } : {}),
    };
    if (bytes) {
      const boundary = 'cibo_' + randomUUID();
      const body = Buffer.concat([
        Buffer.from(
          '--' +
            boundary +
            '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
            JSON.stringify(meta) +
            '\r\n--' +
            boundary +
            '\r\nContent-Type: application/octet-stream\r\n\r\n',
        ),
        bytes,
        Buffer.from('\r\n--' + boundary + '--\r\n'),
      ]);
      return metadata(
        await send(upload + query({ uploadType: 'multipart' }), 'POST', body, {
          'Content-Type': 'multipart/related; boundary=' + boundary,
        }),
      );
    }
    return metadata(
      await send(
        base + (source ? '/' + googleId(source) + '/copy' : '') + query(),
        'POST',
        JSON.stringify(source ? meta : { ...meta, mimeType: folderMime }),
        { 'Content-Type': 'application/json' },
      ),
    );
  }
  async function update(
    current: Stored,
    change: { bytes: Buffer; mime: string } | { parent: string; name: string },
  ) {
    if (!current.etag || !/^"[^"]+"$/.test(current.etag))
      throw new HttpError(
        409,
        '조건부 변경이 지원되지 않아 원본을 유지했습니다. 새 파일로 가져오세요.',
      );
    const headers = { 'If-Match': current.etag };
    const path = '/' + googleId(current.id);
    if ('bytes' in change)
      return metadata(
        await send(
          upload + path + query({ uploadType: 'media' }),
          'PATCH',
          change.bytes,
          { ...headers, 'Content-Type': change.mime },
        ),
      );
    const parent = current.parents?.[0];
    if (!parent) throw changed();
    const params: Record<string, string> =
      parent === change.parent
        ? {}
        : {
            addParents: googleId(change.parent),
            removeParents: googleId(parent),
          };
    return metadata(
      await send(
        base + path + query(params),
        'PATCH',
        JSON.stringify({ name: change.name }),
        { ...headers, 'Content-Type': 'application/json' },
      ),
    );
  }
  async function readForCommit(id: string, mime?: string) {
    const r = await send(
      base +
        '/' +
        googleId(id) +
        (mime
          ? '/export?' + new URLSearchParams({ mimeType: mime })
          : '?alt=media'),
    );
    const reader = r.body?.getReader();
    if (!reader) throw changed();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (
        let part = await reader.read();
        !part.done;
        part = await reader.read()
      ) {
        size += part.value.length;
        if (size > maxFileBytes)
          throw new HttpError(413, '파일당 16MB까지 커밋할 수 있습니다.');
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, size);
  }
  async function trashed(id: string, parent: string, name: string) {
    const f = (await (
      await send(base + '/' + googleId(id) + query())
    ).json()) as Stored;
    return (
      f.id === id &&
      f.trashed === true &&
      f.parents?.length === 1 &&
      f.parents[0] === parent &&
      f.name?.normalize('NFC') === name
    );
  }
  async function changeFile(
    current: Stored,
    patch: { name: string } | { trashed: true },
  ) {
    if (!current.etag || !/^"[^"]+"$/.test(current.etag)) throw changed();
    await send(
      base + '/' + googleId(current.id) + '?fields=id',
      'PATCH',
      JSON.stringify(patch),
      { 'Content-Type': 'application/json', 'If-Match': current.etag },
    );
  }
  return { get, find, create, update, readForCommit, trashed, changeFile };
}
export type SyncStore = Pick<
  ReturnType<typeof googleSyncStore>,
  'get' | 'create' | 'update'
> & {
  find: (parent: string, name: string) => Promise<string | undefined>;
};
