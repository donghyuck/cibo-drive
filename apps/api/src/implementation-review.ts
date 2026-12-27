// Read only from the selected GitLab project. Never follow URLs from issue/MR text.
type Get = (
  endpoint: string,
  params?: Record<string, string | number>,
) => Promise<{ body: unknown; next?: number | null }>;
type Row = Record<string, unknown>;
const obj = (x: unknown): Row =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Row) : {};
const rows = (x: unknown) => (Array.isArray(x) ? x.map(obj) : []);
const sha = (s: unknown) =>
  typeof s === 'string' && /^[a-f0-9]{40,64}$/i.test(s) ? s : undefined;
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const safePath = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.length <= 512 &&
  s
    .split('/')
    .every(
      (p) => p && p !== '.' && p !== '..' && !/[\\%\x00-\x1f\x7f]/.test(p),
    );
const pathUrl = (s: string) => s.split('/').map(encodeURIComponent).join('/');
const isTest = (p: string) =>
  /(?:^|\/)(?:tests?|specs?|__tests__)\/|(?:test|spec|regression)\.[^.]+$/i.test(
    p,
  );

export function validationNotes(description: string) {
  const lines = description.split(/\r?\n/);
  const partial = lines
    .filter((l) =>
      /^\s*\|[^|]+\|\s*(일부|미확인|미검증|partial|not tested)\s*\|/i.test(l),
    )
    .map((l) =>
      l
        .split('|')
        .slice(1, 4)
        .map((s) => s.trim())
        .join(' · ')
        .slice(0, 220),
    );
  const missing = lines
    .filter((l) => /^\s*\|[^|]+\|\s*(미구현|not implemented)\s*\|/i.test(l))
    .map((l) => l.split('|')[1].trim().slice(0, 100));
  const check = lines.find((l) => /\bverify:\s*OK\b/i.test(l));
  const summary = lines.find(
    (l) => /gradle[w]?\s+test|tests?\s+run:/i.test(l) && /\d/.test(l),
  );
  const manual = lines.find((l) =>
    /^-\s*\[ \]\s*(?:manual (?:verification|check)|수동 검증)/i.test(l),
  );
  return {
    verifyReported: !!check,
    testsReported: summary?.slice(0, 190),
    reportedFailure:
      !!summary &&
      /(?:실패|failures?|failed)\s*[:=]?\s*[1-9]|[1-9]\d*\s*(?:건\s*)?(?:failed|failures?)/i.test(
        summary,
      ),
    manualPending: manual?.slice(0, 120),
    partial: partial.slice(0, 4),
    missing: missing.slice(0, 4),
  };
}

async function pipeline(get: Get, mr: Row, base: string) {
  let head = obj(mr.head_pipeline);
  if (!positive(head.id) && sha(mr.sha)) {
    const list = await get('pipelines', {
      sha: String(mr.sha),
      per_page: 5,
    }).catch(() => null);
    head =
      rows(list?.body).find(
        (p) =>
          p.sha === mr.sha && String(p.project_id) === String(mr.project_id),
      ) ?? {};
  }
  if (
    !positive(head.id) ||
    !sha(mr.sha) ||
    head.sha !== mr.sha ||
    String(head.project_id ?? mr.project_id) !== String(mr.project_id)
  )
    return;
  const info = {
    url: base + '/-/pipelines/' + head.id,
    status: String(head.status),
    sha: head.sha,
  };
  const report = await get(
    'pipelines/' + head.id + '/test_report_summary',
  ).catch(() => null);
  const total = obj(obj(report?.body).total);
  const counts = ['count', 'success', 'failed', 'skipped', 'error'];
  return {
    ...info,
    ...(counts.every(
      (k) => Number.isSafeInteger(total[k]) && Number(total[k]) >= 0,
    )
      ? { tests: Object.fromEntries(counts.map((k) => [k, total[k]])) }
      : {}),
  };
}

async function sourceEvidence(get: Get, mr: Row, base: string) {
  const branch = mr.target_branch;
  if (!safePath(branch)) return;
  const head = sha(
    obj(
      obj((await get('repository/branches/' + encodeURIComponent(branch))).body)
        .commit,
    ).id,
  );
  if (!head) return;
  const diffs = await get('merge_requests/' + mr.iid + '/diffs', {
    per_page: 40,
  }).catch(async (error) => {
    // Older servers may only expose per-commit changes. Never cross a project boundary.
    if (!sha(mr.sha) || String(mr.source_project_id) !== String(mr.project_id))
      throw error;
    const page = await get('repository/commits/' + mr.sha + '/diff', {
      per_page: 40,
    });
    return { ...page, next: 1 };
  });
  const changes = rows(diffs.body).filter(
    (d) =>
      safePath(d.new_path) && typeof d.diff === 'string' && !d.deleted_file,
  );
  const testFiles = changes
    .filter((d) => isTest(String(d.new_path)))
    .slice(0, 2)
    .map((d) => base + '/-/blob/' + head + '/' + pathUrl(String(d.new_path)));
  const candidates = changes.filter(
    (d) =>
      !isTest(String(d.new_path)) &&
      /\.(?:[cm]?[jt]sx?|jspf?|tag|java|css|vue|tsx|py|go|kt|html|scss|cs|php|rb|rs)$/i.test(
        String(d.new_path),
      ),
  );
  const files = [];
  for (const change of candidates.slice(0, 4)) {
    const path = String(change.new_path);
    // Check that a substantive added line survives on the target branch.
    const additions = String(change.diff)
      .split('\n')
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1).trim())
      .filter(
        (l) =>
          l.length >= 16 &&
          !/^(?:\/\/|\/\*|\*|# |<!--|<%--|import |package |<%@)/.test(l),
      );
    if (!additions.length) continue;
    const file = await get('repository/files/' + encodeURIComponent(path), {
      ref: head,
    }).catch(() => null);
    const data = obj(file?.body);
    if (
      data.file_path !== path ||
      data.encoding !== 'base64' ||
      typeof data.content !== 'string'
    )
      continue;
    const added = new Set(additions);
    const lines = Buffer.from(data.content, 'base64')
      .toString('utf8')
      .split('\n');
    const index = lines.findIndex(
      (l) => added.has(l.trim()) && !/^<c:(if|choose)\b/.test(l.trim()),
    );
    if (index < 0) continue;
    files.push({
      path,
      line: index + 1,
      url: base + '/-/blob/' + head + '/' + pathUrl(path) + '#L' + (index + 1),
    });
    if (files.length === 2) break;
  }
  return {
    head,
    files,
    testFiles,
    partial: !!diffs.next || files.length < candidates.length,
  };
}

export async function inspectIssue(
  get: Get,
  projectId: string,
  base: string,
  iid: number,
) {
  if (!positive(iid)) throw Error('Invalid issue');
  const scoped = (m: Row) =>
    positive(m.iid) &&
    String(m.project_id) === projectId &&
    m.state === 'merged';
  const closed = await get('issues/' + iid + '/closed_by', {
    per_page: 20,
  }).catch(() => null);
  let matches = rows(closed?.body).filter(scoped);
  if (!matches.length) {
    const list = await get('merge_requests', {
      state: 'merged',
      search: '#' + iid,
      per_page: 20,
    });
    const closes = new RegExp(
      '(?:^|\\s)(?:closes?|fixes|resolves?)\\s+#' + iid + '(?![0-9])',
      'im',
    );
    matches = rows(list.body).filter(
      (m) => scoped(m) && closes.test(String(m.description)),
    );
  }
  if (!matches.length)
    return {
      implementation: 'unverified',
      requiresReview: true,
      reason: 'no_verified_merge',
    } as const;
  const selected = matches.sort((a, b) =>
    String(b.merged_at).localeCompare(String(a.merged_at)),
  )[0];
  const mr = obj((await get('merge_requests/' + selected.iid)).body);
  if (!scoped(mr) || mr.iid !== selected.iid)
    throw Error('Changed merge request');
  const notes = validationNotes(String(mr.description ?? ''));
  const source = await sourceEvidence(get, mr, base).catch(() => undefined);
  const ci = await pipeline(get, mr, base);
  const present = !!source?.files.length;
  const implementation = notes.missing.length
    ? 'reported_gap'
    : present
      ? 'source_verified'
      : 'unverified';
  return {
    implementation,
    requiresReview:
      !present ||
      !!notes.missing.length ||
      !!notes.partial.length ||
      !!notes.manualPending ||
      notes.reportedFailure ||
      !ci?.tests ||
      ci.status !== 'success' ||
      !Number(ci.tests.count) ||
      ci.tests.success !== ci.tests.count ||
      Number(ci.tests.failed) > 0 ||
      Number(ci.tests.error) > 0 ||
      Number(ci.tests.skipped) > 0 ||
      matches.length > 1 ||
      !!closed?.next ||
      !!source?.partial,
    mr: {
      iid: mr.iid,
      url: base + '/-/merge_requests/' + mr.iid,
      branch: mr.target_branch,
      sha: sha(mr.sha),
      mergedAt: mr.merged_at,
      otherMerges: matches.length - 1,
    },
    source,
    reported: notes,
    ci,
  };
}
export type Implementation =
  | Awaited<ReturnType<typeof inspectIssue>>
  | {
      implementation: 'unverified';
      requiresReview: true;
      reason: 'lookup_failed';
    };
