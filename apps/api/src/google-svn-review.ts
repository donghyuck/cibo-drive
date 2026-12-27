import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { HttpError } from './drive-db.js';
import { tokenAccess } from './evidence-search.js';
import type { compareGoogleSvn } from './google-svn-compare.js';

type Rows = Awaited<ReturnType<typeof compareGoogleSvn>>['rows'];
type Compare = (
  account: string,
  drive: string,
  root: string,
  binding: string,
) => Promise<{ rows: Rows; checkedAt: string; hasExclusions?: boolean }>;
type Link = {
  history: boolean;
  svnId: string;
  account: string;
  id: string;
  label: string;
  directory: string;
  drive: string;
  root: string;
};
export type Review = ReturnType<typeof googleSvnReview> & {
  history:(token:string,account:string,id:string)=>Promise<{
    entries:Awaited<ReturnType<ReturnType<typeof import('./svn-history.js').createSvnHistory>>>;
    path:string;valid:()=>Promise<boolean>;
  }|null>;
  workbook:(token:string,account:string,id:string)=>Promise<{
    id:string;path:string;version:string;rows:import('./wbs.js').SheetRow[];valid:()=>Promise<boolean>
  }|null>;
  commits: ReturnType<
    typeof import('./google-commit-request.js').commitRequests
  >;
};
export const reviewInput = {
  bindingId: z.uuid(),
  focus: z.array(z.string().trim().min(1).max(256)).max(12).optional(),
  offset: z.number().int().min(0).max(3000).optional(),
  snapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};
const input = z.object(reviewInput);
const priority = { check: 0, receive: 1, send: 2, same: 3 };

export function summarize(rows: Rows, args: z.infer<typeof input>) {
  const { focus = [], offset = 0 } = args;
  const normalize = (path: string) => path.normalize('NFC').toLowerCase();
  const terms = focus.map(normalize);
  const counts = { receive: 0, send: 0, check: 0, same: 0 };
  const changes = [];
  let related = 0;
  for (const {
    path,
    status,
    reason,
    folder,
    pairedPath,
    driveId,
    recommendation,
  } of rows) {
    counts[status]++;
    if (status === 'same') continue;
    const relevant = terms.some(
      (term) =>
        normalize(path).includes(term) ||
        (pairedPath && normalize(pairedPath).includes(term)),
    );
    if (relevant) related++;
    changes.push({
      path,
      folder,
      status,
      reason,
      relevant,
      ...(recommendation ? { recommendation } : {}),
      ...(pairedPath ? { pairedPath, side: driveId ? 'google' : 'svn' } : {}),
    });
  }
  changes.sort(
    (a, b) =>
      Number(b.relevant) - Number(a.relevant) ||
      priority[a.status] - priority[b.status],
  );
  const snapshot = createHash('sha256')
    .update(JSON.stringify([args.bindingId, terms, rows]))
    .digest('hex');
  if (
    (offset && !args.snapshot) ||
    (args.snapshot && snapshot !== args.snapshot)
  )
    throw new HttpError(
      409,
      '비교 결과가 달라졌습니다. 첫 페이지부터 다시 검토하세요.',
    );
  // Keep the first reply focused. Further pages explicitly request the remainder.
  const limit =
    offset < related || (terms.length && !args.snapshot)
      ? related
      : changes.length;
  const items = [];
  let size = 0;
  for (let i = offset; i < limit && items.length < 30; i++) {
    const item = changes[i];
    size += Buffer.byteLength(JSON.stringify(item));
    if (items.length && size > 12000) break;
    items.push(item);
  }
  const next = offset + items.length;
  return {
    counts,
    related,
    totalChanges: changes.length,
    items,
    snapshot,
    nextOffset: next < changes.length ? next : null,
    excludesHidden: true,
  };
}

export function googleSvnReview(db: Pool, compare: Compare) {
  async function allowed(token: string, id?: string) {
    const result = await db.query<Link>(
      `
      SELECT d.account_id AS account,b.mcp_history AS history,b.svn_id AS "svnId",b.id,b.mcp_review_label AS label,b.directory,b.drive_id AS drive,b.root_id AS root
      FROM (${tokenAccess('$1')}) auth
      JOIN personal_drive_connection d ON d.account_id=auth.member AND d.provider='google'
      JOIN google_svn_binding b ON b.drive_id=d.id
      JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=auth.member
      WHERE auth.status='active' AND b.mcp_review_label IS NOT NULL
        AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id)))
        AND ($2::uuid IS NULL OR b.id=$2)
      ORDER BY b.id`,
      [token, id ?? null],
    );
    return result.rows;
  }
  return {
    async grant(token: string, id: string) {
      return (await allowed(token, id))[0];
    },
    async list(token: string) {
      const links = await allowed(token);
      return {
        bindings: links.map(({ id, label, directory }) => ({
          bindingId: id,
          folderAtGrant: label,
          svnDirectory: directory,
        })),
      };
    },
    async inspect(token: string, account: string, args: z.infer<typeof input>) {
      const [link] = await allowed(token, args.bindingId);
      const unavailable = () =>
        new HttpError(404, '검토가 허용된 연결을 찾을 수 없습니다.');
      if (!link) throw unavailable();
      let result;
      try {
        result = await compare(account, link.drive, link.root, link.id);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409)
          throw new HttpError(
            409,
            '비교 중 변경이 감지되었습니다. 다시 검토하세요.',
          );
        throw new HttpError(
          503,
          '비교 미완료. 연결과 접근 권한을 확인하세요. 최신 상태를 판단할 수 없습니다.',
        );
      }
      if (!(await allowed(token, link.id)).length) throw unavailable();
      return {
        bindingId: link.id,
        checkedAt: result.checkedAt,
        hasExclusions: !!result.hasExclusions,
        ...summarize(result.rows, args),
      };
    },
  };
}
