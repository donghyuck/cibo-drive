import { HttpError } from './drive-db.js';

export type GitLabGet = (
  endpoint: string,
  params?: Record<string, string | number>,
) => Promise<{ body: unknown; next?: number | null }>;
type Row = Record<string, unknown>;
type Stage = 'merge_request' | 'pipeline_list' | 'pipeline' | 'test_report';
type PipelineInfo = { id: number; sha: string; status: string; url: string };
type Counts = {
  count: number;
  success: number;
  failed: number;
  skipped: number;
  error: number;
};
export type CiEvidence = Partial<PipelineInfo> & {
  state:
    | 'pipeline_not_found'
    | 'not_run'
    | 'pending'
    | 'report_missing'
    | 'permission_denied'
    | 'lookup_failed'
    | 'reported';
  stage: Stage;
  reason: string;
  httpStatus?: number;
  tests?: Counts;
};
const obj = (x: unknown): Row =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Row) : {};
const validSha = (v: unknown): v is string =>
  typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(v);

export function lookupError(error: unknown, stage: Stage): CiEvidence {
  const status = error instanceof HttpError ? error.status : undefined;
  const denied = status === 401 || status === 403;
  return {
    stage,
    state: denied ? 'permission_denied' : 'lookup_failed',
    httpStatus: status,
    reason:
      status === 401
        ? 'authentication_required'
        : status === 403
          ? 'access_forbidden'
          : status === 404
            ? 'not_found_or_hidden'
            : status === 429
              ? 'rate_limit'
              : status === 504
                ? 'timeout'
                : 'request_failed',
  };
}

function invalid(stage: Stage, reason: string): CiEvidence {
  return { state: 'lookup_failed', stage, reason };
}

// An empty summary is not a passing test run. Never attach totals to an
// unrelated commit or assume an inaccessible endpoint has no report.
export async function readPipelineReport(
  get: GitLabGet,
  projectId: string,
  base: string,
  row: Row,
): Promise<CiEvidence> {
  if (
    !Number.isSafeInteger(row.id) ||
    Number(row.id) < 1 ||
    String(row.project_id) !== projectId ||
    !validSha(row.sha) ||
    typeof row.status !== 'string' ||
    !row.status
  )
    return invalid('pipeline', 'invalid_pipeline_identity');
  const info: PipelineInfo = {
    id: Number(row.id),
    sha: row.sha,
    status: row.status,
    url: base + '/-/pipelines/' + row.id,
  };
  if (row.status === 'skipped')
    return { ...info, stage: 'pipeline', state: 'not_run', reason: 'skipped' };
  if (
    [
      'created',
      'waiting_for_resource',
      'preparing',
      'pending',
      'running',
      'scheduled',
      'manual',
    ].includes(row.status)
  )
    return {
      ...info,
      stage: 'pipeline',
      state: 'pending',
      reason: 'not_final',
    };
  if (!['success', 'failed', 'canceled'].includes(row.status))
    return { ...info, ...invalid('pipeline', 'unknown_status') };
  const stage = 'test_report';
  let report: Row;
  try {
    report = obj(
      (
        await get('pipelines/' + row.id + '/test_report_summary', {
          per_page: 1,
        })
      ).body,
    );
  } catch (error) {
    return { ...info, ...lookupError(error, stage) };
  }
  const total = obj(report.total);
  if (
    total.suite_error ||
    report.suite_error ||
    (Array.isArray(report.test_suites) &&
      report.test_suites.some((s) => obj(s).suite_error))
  )
    return { ...info, ...invalid(stage, 'suite_error') };
  const { count, success, failed, skipped, error } = total;
  if (
    ![count, success, failed, skipped, error].every(
      (n) => Number.isSafeInteger(n) && Number(n) >= 0,
    ) ||
    Number(count) !==
      Number(success) + Number(failed) + Number(skipped) + Number(error)
  )
    return { ...info, ...invalid(stage, 'invalid_totals') };
  if (count === 0) {
    if (!Array.isArray(report.test_suites) || report.test_suites.length)
      return { ...info, ...invalid(stage, 'empty_or_invalid_suite') };
    return {
      ...info,
      stage,
      state: 'report_missing',
      reason: 'no_published_tests',
    };
  }
  return {
    ...info,
    stage,
    state: 'reported',
    reason: 'test_summary',
    tests: { count, success, failed, skipped, error } as Counts,
  };
}

export async function mergeRequestCi(
  get: GitLabGet,
  mr: Row,
  base: string,
): Promise<CiEvidence> {
  if (!validSha(mr.sha) || !mr.project_id)
    return invalid('merge_request', 'missing_commit_identity');
  const projectId = String(mr.project_id);
  const same = (p: Row) =>
    p.sha === mr.sha && String(p.project_id) === projectId;
  const head = obj(mr.head_pipeline);
  if (same(head) && head.id)
    return readPipelineReport(get, projectId, base, head);
  let page;
  try {
    page = await get('pipelines', {
      sha: mr.sha,
      per_page: 20,
      order_by: 'id',
      sort: 'desc',
    });
  } catch (error) {
    return { ...lookupError(error, 'pipeline_list'), sha: mr.sha };
  }
  if (!Array.isArray(page.body))
    return invalid('pipeline_list', 'invalid_list');
  const match = page.body.map(obj).find(same);
  if (match) return readPipelineReport(get, projectId, base, match);
  if (page.body.length || page.next || head.id)
    return { ...invalid('pipeline_list', 'identity_mismatch'), sha: mr.sha };
  return {
    stage: 'pipeline_list',
    state: 'pipeline_not_found',
    reason: 'no_visible_pipeline_for_sha',
    sha: mr.sha,
  };
}

export async function pipelineById(
  get: GitLabGet,
  projectId: string,
  base: string,
  id: number,
): Promise<CiEvidence> {
  if (!Number.isSafeInteger(id) || id < 1)
    return invalid('pipeline', 'invalid_pipeline_id');
  try {
    const row = obj((await get('pipelines/' + id)).body);
    if (row.id !== id) return invalid('pipeline', 'identity_mismatch');
    return readPipelineReport(get, projectId, base, row);
  } catch (error) {
    return lookupError(error, 'pipeline');
  }
}
