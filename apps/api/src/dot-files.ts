import { z } from 'zod';
import type pg from 'pg';
import { extname } from 'node:path';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { aiTree } from './drive-reads.js';
import { tokenAccess } from './evidence-search.js';
import { HttpError, nameOf } from './drive-db.js';
import { createEntry, sha256 } from './drive-create.js';
import { storageFor } from './object-storage.js';
import { writer } from './mcp-write.js';
import { track } from './ai-job-log.js';
import { merge } from './mcp-rework.js';
import type { Settings } from './drive.js';

type DB = pg.Pool | pg.PoolClient;
const limit = 8 * 1024 * 1024;
const missing = () =>
  new HttpError(404, '이 팀에서 접근 가능한 항목을 찾지 못했습니다.');
const changed = () =>
  new HttpError(
    409,
    '원본 버전 또는 경로가 바뀌었습니다. 최신본을 다시 확인하세요.',
  );
const denied = () =>
  new HttpError(
    403,
    '세부 정보 → AI 작업 권한에서 작업 폴더와 원본 읽기·생성·변경 권한을 확인하세요.',
  );
const ref = z
  .object({
    fileId: z.uuid(),
    revision: z.number().int().nonnegative(),
    parentId: z.uuid(),
    name: z.string().min(1).max(200),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Ref = z.infer<typeof ref>;
const patch = z
  .object({ before: z.string().min(1).max(4000), after: z.string().max(4000) })
  .strict();
export const patchInput = {
  source: ref,
  edits: z.array(patch).min(1).max(20),
  jobId: z.uuid().optional(),
};
export const originalInput = {
  fileId: z.uuid(),
  revision: z.number().int().nonnegative().optional(),
  format: z.enum(['auto', 'base64']).default('auto'),
  offset: z.number().int().min(0).default(0),
};
const originalSchema = z.object(originalInput);
export const generatedInput = {
  parentId: z.uuid(),
  name: z.string().min(1).max(200),
  jobId: z.uuid().optional(),
  source: ref.optional(),
  file: z
    .object({
      download_url: z.string(),
      file_id: z.string(),
      mime_type: z.string().optional(),
      file_name: z.string().optional(),
    })
    .strict(),
};
const generatedSchema = z.object(generatedInput);
const editSchema = z.object({
  ...patchInput,
  copyName: z.string().min(1).max(200).optional(),
});
let occupied = false;
async function serial<T>(run: () => Promise<T>) {
  if (occupied)
    throw new HttpError(
      429,
      '다른 원본 작업이 진행 중입니다. 잠시 후 다시 시도하세요.',
    );
  occupied = true;
  try {
    return await run();
  } finally {
    occupied = false;
  }
}
export async function info(db: DB, space: number, hash: string, id: string) {
  const {
    rows: [r],
  } = await db.query(
    aiTree +
      ` SELECT f.artcl_idntfr id,f.up_artcl_idntfr parent,f.artcl_nm name,f.cn_ver_no revision,
    f.file_sha256 hash,f.file_sz::float8 size,f.s3_objt_key AS key,f.storage_id,
    auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'create') AND drive_root_allowed(auth.member,$1,f.storage_id,'create') AS create_ok,
    auth.editable AND auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'update') AND drive_root_allowed(auth.member,$1,f.storage_id,'update') AS update_ok,
    auth.trashable AND auth.writable AND NOT s.writes_paused AND ai_allowed($1,f.artcl_idntfr,'delete') AND drive_root_allowed(auth.member,$1,f.storage_id,'delete') AS delete_ok,
    auth.originals OR (coalesce(auth.chat_client,false) AND auth.writable AND auth.editable AND ai_allowed($1,f.artcl_idntfr,'update') AND drive_root_allowed(auth.member,$1,f.storage_id,'update')
    AND EXISTS(SELECT 1 FROM ai_folder_policy p JOIN doc_space_acs_authrt m ON m.acnt_idntfr=p.chatgpt_reader AND m.doc_space_idntfr=p.space_id
    WHERE p.space_id=$1 AND p.folder_id=ANY(f.ids) AND p.mode='work' AND p.chatgpt_reader=auth.member AND m.team_role_cd='admin')) AS original_ok
    FROM tree f JOIN object_storage s USING(storage_id)
    JOIN (${tokenAccess('$3')}) auth ON auth.space=$1 AND auth.member IS NOT NULL AND auth.status='active'
    WHERE f.artcl_idntfr=$2`,
    [space, id, hash],
  );
  if (!r) throw missing();
  return r;
}
export async function permissions(
  db: DB,
  space: number,
  hash: string,
  id?: string,
) {
  if (id) {
    const r = await info(db, space, hash, id);
    return {
      id,
      name: r.name,
      folder: !r.key,
      canReadOriginal: r.original_ok,
      canCreate: !r.key && r.create_ok,
      canUpdate: r.update_ok,
      canDelete: r.delete_ok,
    };
  }
  const { rows } = await db.query(
    aiTree +
      " SELECT a.artcl_idntfr id,a.path,s.display_name storage FROM tree a JOIN ai_folder_policy p ON p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='work' JOIN object_storage s ON s.storage_id=a.storage_id WHERE EXISTS(SELECT 1 FROM (" +
      tokenAccess('$2') +
      ") auth WHERE auth.space=$1 AND auth.member IS NOT NULL AND auth.status='active') ORDER BY a.path LIMIT 101",
    [space, hash],
  );
  return {
    workFolders: rows.slice(0, 100),
    more: rows.length > 100,
    notice: '각 대상의 실제 권한은 itemId로 확인하세요.',
  };
}
export async function raw(settings: Settings, r: any) {
  if (!r.key || !r.original_ok) throw denied();
  if (r.size === null || r.size > limit)
    throw new HttpError(413, '직접 원본 작업은 8 MiB까지 지원합니다.');
  const { s3, bucket } = await storageFor(settings, r.storage_id);
  const obj = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: r.key }),
    { abortSignal: AbortSignal.timeout(20000) },
  );
  if (!obj.Body || obj.ContentLength !== r.size) {
    if (obj.Body && 'destroy' in obj.Body) obj.Body.destroy();
    throw changed();
  }
  const view = await obj.Body.transformToByteArray();
  const bytes = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  if (bytes.length !== r.size || (r.hash && sha256(bytes) !== r.hash))
    throw changed();
  return bytes;
}
function matches(r: any, s: Ref) {
  if (!r.original_ok) throw denied();
  if (
    !r.key ||
    r.revision !== s.revision ||
    r.name !== s.name ||
    r.parent !== s.parentId ||
    (r.hash && r.hash !== s.sha256)
  )
    throw changed();
}
const office = (name: string) =>
  ['.docx', '.pptx'].includes(extname(name).toLowerCase());
const plain = (name: string) =>
  [
    '.txt',
    '.md',
    '.csv',
    '.json',
    '.xml',
    '.html',
    '.log',
    '.yaml',
    '.yml',
  ].includes(extname(name).toLowerCase());
async function document(
  bytes: Buffer,
  name: string,
  edits: z.infer<typeof patch>[],
) {
  const result = await merge('document', [
    bytes,
    Buffer.from(JSON.stringify(edits)),
    Buffer.from(extname(name).toLowerCase()),
  ]);
  if (!Buffer.isBuffer(result))
    throw new HttpError(
      409,
      '일치하는 문구가 한 곳이어야 합니다. 서식을 보존할 수 없으면 별도 파일로 저장하세요.',
    );
  return result;
}
export async function original(
  settings: Settings,
  space: number,
  hash: string,
  args: z.infer<typeof originalSchema>,
) {
  return serial(async () => {
    if (args.offset && args.revision === undefined) throw changed();
    const row = await info(settings.db, space, hash, args.fileId);
    if (args.revision !== undefined && args.revision !== row.revision)
      throw changed();
    const bytes = await raw(settings, row);
    const source = {
      fileId: row.id,
      name: row.name,
      parentId: row.parent,
      revision: row.revision,
      sha256: sha256(bytes),
    };
    const binary =
      args.format === 'base64' || (!office(row.name) && !plain(row.name));
    const value = binary
      ? bytes
      : new TextDecoder('utf-8', { fatal: true }).decode(
          office(row.name) ? await document(bytes, row.name, []) : bytes,
        );
    const end = Math.min(value.length, args.offset + (binary ? 12288 : 6000));
    if (args.offset > value.length) throw changed();
    const current = await info(settings.db, space, hash, row.id);
    matches(current, source);
    if (current.key !== row.key) throw changed();
    const content =
      typeof value === 'string'
        ? {
            text: value.slice(args.offset, end),
            format: office(row.name) ? 'office-text' : 'utf8',
          }
        : {
            base64: value.subarray(args.offset, end).toString('base64'),
            format: 'base64',
          };
    return {
      source,
      size: bytes.length,
      ...content,
      nextOffset: end < value.length ? end : null,
    };
  });
}
export async function persist(
  settings: Settings,
  space: number,
  hash: string,
  parentId: string,
  name: string,
  bytes: Buffer,
  source?: Ref,
  job?: string,
  explicitCopy=false,
) {
  const copy = !!source && name !== source.name;
  const replace =
    source && !copy
      ? { id: source.fileId, revision: source.revision }
      : undefined;
  if (
    source &&
    (parentId !== source.parentId ||
      extname(name).toLowerCase() !== extname(source.name).toLowerCase())
  )
    throw changed();
  if (!bytes.length || bytes.length > limit)
    throw new HttpError(
      413,
      '빈 파일 또는 8 MiB 초과 파일은 저장할 수 없습니다.',
    );
  if (source && source.sha256 === sha256(bytes))
    throw new HttpError(409, '원본과 내용이 같습니다.');
  const user = await writer(
    settings.db,
    hash,
    false,
    replace ? 'edit' : undefined,
  );
  if (user.space_id !== space) throw denied();
  let jobId: string | undefined;
  const saved = await createEntry(
    settings,
    user,
    parentId,
    name,
    bytes,
    async (c) => {
      const current = await writer(c, hash, true, replace ? 'edit' : undefined);
      if (current.id !== user.id || current.space_id !== space) throw denied();
      if (source) {
        const file = await info(c, space, hash, source.fileId);
        matches(file, source);
        if (replace && !file.update_ok) throw denied();
      }
      if (!replace) {
        const parent = await info(c, space, hash, parentId);
        if (parent.key || !parent.create_ok) throw denied();
        if (
          (
            await c.query(
              'SELECT 1 FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_nm=$3 AND del_grp_idntfr IS NULL',
              [space, parentId, name],
            )
          ).rowCount
        )
          throw changed();
      }
      jobId = await track(c, user, job);
      if (replace)
        await c.query(
          'INSERT INTO ai_job_file(job_id,file_id,base_version) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [jobId, replace.id, replace.revision],
        );
    },
    replace,undefined,explicitCopy,
  );
  return {
    jobId,
    fileId: saved.id,
    name,
    parentId,
    revision: 'revision' in saved ? saved.revision : 0,
    size: saved.size,
    sha256: saved.sha256,
    previousRevision: replace?.revision,
    savedAsCopy: copy,
  };
}
export async function editOriginal(
  settings: Settings,
  space: number,
  hash: string,
  args: z.infer<typeof editSchema>,
) {
  return serial(async () => {
    const { source, edits, jobId } = args;
    const name = args.copyName ? nameOf(args.copyName) : source.name;
    if (args.copyName && name === source.name) throw changed();
    const row = await info(settings.db, space, hash, source.fileId);
    matches(row, source);
    const bytes = await raw(settings, row);
    if (sha256(bytes) !== source.sha256) throw changed();
    let out: Buffer;
    if (office(source.name)) out = await document(bytes, source.name, edits);
    else if (plain(source.name)) {
      let value = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      for (const { before, after } of edits) {
        const index = value.indexOf(before);
        if (index === -1 || value.lastIndexOf(before) !== index)
          throw changed();
        value =
          value.slice(0, index) + after + value.slice(index + before.length);
      }
      out = Buffer.from(value);
    } else
      throw new HttpError(
        415,
        '이 형식은 수정본 파일을 첨부하거나 지원되는 Excel 셀 편집 도구를 사용하세요.',
      );
    return persist(
      settings,
      space,
      hash,
      source.parentId,
      name,
      out,
      source,
      jobId,
    );
  });
}
export async function receiveFile(
  input: z.infer<typeof generatedSchema>['file'],
  request = fetch,
) {
  let url: URL;
  try {
    url = new URL(input.download_url);
  } catch {
    console.warn('attachment_download','invalid_url');
    throw new HttpError(400,'ChatGPT 원본 첨부 참조가 필요합니다.');
  }
  if (
    !input.file_id ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    (!/^([a-z0-9-]+\.)*oaiusercontent\.com$/.test(url.hostname) &&
      url.hostname !== 'files.openai.com' &&
      !/^oaisd(?:mnt|sor)pr[a-z0-9]+\.blob\.core\.windows\.net$/.test(url.hostname) &&
      !/^oaisdmntpr[a-z0-9-]+aws\.s3\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname))
  ){
    console.warn('attachment_download','rejected_origin');
    throw new HttpError(400, 'ChatGPT 파일 첨부를 다시 선택하세요.');
  }
  const response = await request(url, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(30000),
  }).catch(()=>{
    console.warn('attachment_download','network_error');
    throw new HttpError(502,'ChatGPT 원본 다운로드에 실패했습니다.');
  });
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get('content-length')) > limit ||
    response.headers.get('content-type')?.includes('text/html')
  ) {
    console.warn('attachment_download','rejected_response',response.status);
    await response.body?.cancel();
    throw new HttpError(400, '첨부 파일의 크기 또는 유효 시간을 확인하세요.');
  }
  const reader = response.body.getReader();
  let size = 0;
  const parts: Uint8Array[] = [];
  try {
    for (
      let part = await reader.read();
      !part.done;
      part = await reader.read()
    ) {
      size += part.value.length;
      if (size > limit)
        throw new HttpError(413, '첨부 파일은 8 MiB까지 가능합니다.');
      parts.push(part.value);
    }
  } catch(error){
    console.warn('attachment_download','stream_failed');
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
  console.info('attachment_download','complete');
  return Buffer.concat(parts, size);
}
export async function generated(
  settings: Settings,
  space: number,
  hash: string,
  args: z.infer<typeof generatedSchema>,
) {
  return serial(async () => {
    const { parentId, source, file } = args,
      name = nameOf(args.name);
    if (source) {
      const row = await info(settings.db, space, hash, source.fileId);
      matches(row, source);
      if (
        !row.update_ok ||
        parentId !== source.parentId ||
        name !== source.name ||
        !row.hash
      )
        throw denied();
    } else {
      const folder = await info(settings.db, space, hash, parentId);
      if (folder.key || !folder.create_ok) throw denied();
    }
    if (
      file.file_name &&
      extname(file.file_name).toLowerCase() !== extname(name).toLowerCase()
    )
      throw new HttpError(400, '첨부 파일 확장자를 확인하세요.');
    const bytes = await receiveFile(file);
    return persist(
      settings,
      space,
      hash,
      parentId,
      name,
      bytes,
      source,
      args.jobId,
    );
  });
}
