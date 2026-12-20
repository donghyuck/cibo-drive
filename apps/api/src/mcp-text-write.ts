import { extname } from 'node:path';
import { z } from 'zod';
import { writer } from './mcp-write.js';
import { createEntry } from './drive-create.js';
import { HttpError, nameOf } from './drive-db.js';
import { requireAi } from './ai-folders.js';
import { aiTree } from './drive-reads.js';
import { track } from './ai-job-log.js';
import type { Settings } from './drive.js';

export const textInput = {
  parentId: z.uuid(),
  name: z.string().min(1).max(200),
  text: z.string().min(1).max(6000),
  jobId: z.uuid().optional(),
};
export const replaceTextInput = {
  ...textInput,
  fileId: z.uuid(),
  revision: z.number().int().nonnegative(),
};
type TextInput = {
  parentId: string;
  name: string;
  text: string;
  jobId?: string;
};
type Replace = TextInput & { fileId: string; revision: number };

export function writeConsent(origin: string, edit: boolean) {
  const scopes = edit
    ? 'documents:read documents:write documents:edit'
    : 'documents:read documents:write';
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: 'Cibo Drive 연결에 쓰기 권한이 필요합니다. 기존 파일은 변경되지 않았습니다.',
      },
    ],
    _meta: {
      'mcp/www_authenticate': [
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", error="insufficient_scope", error_description="Authorize Cibo Drive file changes", scope="${scopes}"`,
      ],
    },
  };
}

export async function saveTeamText(
  settings: Settings,
  hash: string,
  input: TextInput | Replace,
) {
  const replacement =
    'fileId' in input
      ? { id: input.fileId, revision: input.revision }
      : undefined;
  const perm = replacement ? 'edit' : undefined;
  const actor = await writer(settings.db, hash, false, perm);
  const name = nameOf(input.name);
  if (
    !['.md', '.txt'].includes(extname(name).toLowerCase()) ||
    input.text.includes('\0')
  )
    throw new HttpError(
      400,
      '일반 텍스트 또는 마크다운 파일만 저장할 수 있습니다.',
    );
  let jobId: string | undefined;
  const result = await createEntry(
    settings,
    actor,
    input.parentId,
    name,
    Buffer.from(input.text, 'utf8'),
    async (c) => {
      const locked = await writer(c, hash, true, perm);
      if (actor.space_id !== locked.space_id || actor.id !== locked.id)
        throw new HttpError(403, '팀 연결을 확인하세요.');
      const { rowCount } = await c.query(
        aiTree +
          ' SELECT FROM tree WHERE artcl_idntfr=$2 AND s3_objt_key IS NULL',
        [actor.space_id, input.parentId],
      );
      if (!rowCount) throw new HttpError(404, '대상 폴더가 없습니다.');
      await requireAi(
        c,
        actor.space_id,
        replacement?.id ?? input.parentId,
        replacement ? 'update' : 'create',
      );
      if (
        !replacement &&
        (
          await c.query(
            'SELECT FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_nm=$3 AND del_grp_idntfr IS NULL',
            [actor.space_id, input.parentId, name],
          )
        ).rowCount
      )
        throw new HttpError(
          409,
          '이미 사용 중인 이름입니다. 먼저 기존 파일을 확인하세요.',
        );
      if (replacement) {
        const current = await c.query(
          aiTree +
            ' SELECT FROM tree WHERE artcl_idntfr=$2 AND up_artcl_idntfr=$3 AND artcl_nm=$4 AND s3_objt_key IS NOT NULL AND cn_ver_no=$5',
          [
            actor.space_id,
            replacement.id,
            input.parentId,
            name,
            replacement.revision,
          ],
        );
        if (!current.rowCount)
          throw new HttpError(
            409,
            '버전이나 파일 경로가 달라졌습니다. 최신본을 다시 읽고 변경 사항을 비교하세요.',
          );
      }
      jobId = await track(c, locked, input.jobId);
      if (replacement)
        await c.query(
          'INSERT INTO ai_job_file(job_id,file_id,base_version) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [jobId, replacement.id, replacement.revision],
        );
    },
    replacement,
  ).catch((error) => {
    if (
      error instanceof HttpError &&
      error.status === 409 &&
      error.message.includes('같은 내용')
    )
      throw new HttpError(409, '중복된 내용입니다.');
    throw error;
  });
  return {
    ...result,
    revision: 'revision' in result ? result.revision : 0,
    jobId,
    fileId: result.id,
  };
}
