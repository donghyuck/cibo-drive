import type { Implementation } from './implementation-review.js';
import { issueSignals } from './issue-mapping.js';
import {
  weeklyInput,
  weeklyMail,
  weeklyReport,
  within,
} from './weekly-review.js';
import { rankedMail } from './mail-subject.js';
import { reconcileWbs, wbsTasks } from './wbs.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import type { Review } from './google-svn-review.js';
import type { gitlab } from './gitlab.js';
import type { personalMail } from './personal-mail.js';
import type { mybox } from './mybox.js';
import { aiTree } from './drive-reads.js';
import { searchPassages } from './evidence-search.js';
import { mcpTrace, recordMcpEvidence } from './mcp-timing.js';

const term = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const focus = z.array(term).min(1).max(6);
export const labelInput = {
  label: term,
  weekly: weeklyInput
    .optional()
    .describe(
      'Use mode=wbs_gitlab for WBS/issue mapping only. Omit mode only for explicit whole-project reviews including mail. Inclusive KST dates, max 7 days. Use label and weekly alone.',
    ),
  teamQuestion: z.string().trim().min(1).max(1000).optional(),
  includeOutsideTeam: z.boolean().default(false),
  wbs: z
    .object({ terms: focus, asOf: z.iso.date(), sheet: term.optional() })
    .optional(),
  googleSvnFocus: focus.optional(),
  myboxFilename: term.optional(),
  gitlab: z
    .object({
      terms: focus,
      project: term.optional(),
      kind: z.enum(['commits', 'issues', 'merge_requests']).default('commits'),
      date: z.iso.date().optional(),
    })
    .optional(),
  mail: z
    .object({
      provider: z.enum(['bizbee', 'naver']),
      connectionId: z.uuid().optional(),
      terms: focus.describe(
        'Short subject keywords, one per entry. Omit generic reply words.',
      ),
      since: z.iso
        .date()
        .optional()
        .describe(
          'Only if the user gives a lower date bound for mail. Never infer from a WBS as-of date.',
        ),
    })
    .optional(),
};
const schema = z.object(labelInput);
type Query = z.infer<typeof schema>;
type Context = {
  settings: Settings;
  tokenHash: string;
  actor: { id: string; space_id: number };
  review: Review;
  git: ReturnType<typeof gitlab>;
  box: ReturnType<typeof mybox>;
  mail: ReturnType<typeof personalMail>;
};
type Scope = 'label' | 'outside_label' | 'keyword_only';
type Evidence = {
  implementation?: Implementation;
  signals?: ReturnType<typeof issueSignals>;
  id: string;
  citation: string;
  text: string;
  metadataOnly?: boolean;
  request?: boolean;
  reply?: { status: string; citation?: string };
  issue?: { state: string; due: string | null; overdue: boolean };
};
type Batch = {
  items: Evidence[];
  unlinked?: boolean;
  limited?: boolean;
  needsSelection?: boolean;
  unavailable?: boolean;
};
type Task = { source: string; scope: Scope; run: () => Promise<Batch> };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const norm = (s: string) => s.normalize('NFC').toLowerCase();
function rank<T>(items: T[], words: string[], read: (item: T) => string) {
  return items
    .map((item) => ({
      item,
      hits: words.filter((w) => norm(read(item)).includes(norm(w))).length,
    }))
    .filter((x) => x.hits)
    .sort((a, b) => b.hits - a.hits)
    .map((x) => x.item);
}
export async function parallelEvidence(tasks: Task[]) {
  return Promise.all(
    tasks.map(async ({ source, scope, run }) => {
      const start = performance.now();
      try {
        const {
          items,
          limited = false,
          needsSelection,
          unavailable,
          unlinked,
        } = await run();
        const status = unlinked
          ? 'not_linked'
          : needsSelection
            ? 'select_account'
            : unavailable
              ? 'unavailable'
              : items.length
                ? 'ok'
                : 'no_match';
        return {
          source,
          scope,
          status,
          limited,
          items,
          ms: Math.round(performance.now() - start),
        };
      } catch {
        return {
          source,
          scope,
          status: 'unavailable',
          limited: true,
          items: [] as Evidence[],
          ms: Math.round(performance.now() - start),
        };
      }
    }),
  );
}

export async function labelEvidence(
  q: Query,
  { settings, tokenHash, actor, git, box, review, mail }: Context,
) {
  const week = q.weekly;
  if (
    week &&
    (q.includeOutsideTeam ||
      q.mail ||
      q.gitlab ||
      q.wbs ||
      q.googleSvnFocus ||
      q.myboxFilename ||
      q.teamQuestion)
  )
    throw new Error('Use label and weekly alone');
  const started = performance.now();
  const { db, origin, embeddings } = settings;
  const space = actor.space_id;
  const ctx = await git.context(actor, q.label);
  if (!ctx.label)
    return {
      status: 'label_unresolved',
      nextAction: ctx.matches?.length ? 'confirm_label' : 'check_label_name',
      matches: ctx.matches,
      sources: [],
    };
  const { label } = ctx;
  const names: string[] = [
    ...new Set<string>([label.name, ...label.aliases]),
  ].filter((s) => s.trim());
  const tasks: Task[] = [];
  const teamHits: Array<{
    fileId: string;
    previewUrl: string;
    text: string;
    revision: number;
    outside: boolean;
  }> = [];
  const checks: Array<() => Promise<boolean>> = [];
  // Use the same authorized tree for candidate generation and the final scope check.
  async function teamRows(ids: string[] | null) {
    return (
      await db.query<{ id: string; revision: number; linked: boolean }>(
        aiTree +
          `
    SELECT f.artcl_idntfr id,f.cn_ver_no revision, EXISTS(
      SELECT 1 FROM team_item_label t JOIN drive_label l ON l.id=t.label_id AND l.space_id=t.space_id
      WHERE t.space_id=$1 AND l.id=$2 AND (t.item_id=f.artcl_idntfr OR (l.inherit AND t.item_id=ANY(f.ids)))
    ) linked FROM tree f WHERE f.s3_objt_key IS NOT NULL AND
    (CASE WHEN $3::uuid[] IS NOT NULL THEN f.artcl_idntfr=ANY($3)
     ELSE EXISTS(SELECT FROM unnest($4::text[]) n WHERE strpos(lower(normalize(array_to_string(f.path,'/'))),lower(normalize(n)))>0) END)
    ORDER BY f.artcl_idntfr LIMIT 51`,
        [space, label.id, ids, names],
      )
    ).rows;
  }
  const mappingOnly = week?.mode === 'wbs_gitlab';
  const question =
    week && !mappingOnly
      ? [
          label.name,
          week.start,
          week.end,
          '주간 진행 실적 지연 이슈 요청 일정',
        ].join(' ')
      : q.teamQuestion;
  if (question) {
    for (const outside of q.includeOutsideTeam ? [false, true] : [false]) {
      tasks.push({
        source: 'team',
        scope: outside ? 'outside_label' : 'label',
        run: async () => {
          if (!outside && !ctx.team?.length)
            return { items: [], unlinked: true };
          if (!embeddings) return { items: [], unavailable: true };
          const rows = outside ? await teamRows(null) : [];
          const candidateIds = rows
            .filter((r) => !r.linked)
            .slice(0, 50)
            .map((r) => r.id);
          if (outside && !candidateIds.length)
            return { items: [], limited: rows.length > 50 };
          const hits = await searchPassages(
            db,
            embeddings,
            origin,
            space,
            { kind: 'mcp', hash: tokenHash },
            question,
            4,
            undefined,
            undefined,
            outside ? { candidateIds } : { labelId: label.id },
          );
          const items = hits.results.map((h) => ({
            id: h.fileId,
            citation: h.previewUrl,
            text: h.text,
          }));
          teamHits.push(...hits.results.map((h) => ({ ...h, outside })));
          return { items, limited: rows.length > 50 || items.length === 4 };
        },
      });
    }
  }
  const unlinked = async () => ({ items: [], unlinked: true });
  const schedule: Array<{
    task: ReturnType<typeof wbsTasks>[number];
    citation: string;
  }> = [];
  const wbs = week ? { terms: [], asOf: week.end, sheet: week.sheet } : q.wbs;
  if (wbs) {
    const links = ctx.googleSvn!.slice(0, 3);
    if (!links.length)
      tasks.push({ source: 'wbs', scope: 'label', run: unlinked });
    for (const link of links)
      tasks.push({
        source: 'wbs',
        scope: 'label',
        run: async () => {
          const file = await review.workbook(
            tokenHash,
            actor.id,
            link.bindingId,
          );
          if (!file) return unlinked();
          checks.push(file.valid);
          const matches = wbsTasks(
            file.rows,
            wbs.terms,
            wbs.asOf,
            wbs.sheet,
            !!week,
          );
          const rows = (week ? matches : matches.slice(0, 12)).map((task) => ({
            task,
            citation:
              file.path +
              ' · v' +
              file.version +
              ' · ' +
              task.sheet +
              '!' +
              task.row +
              ' · https://drive.google.com/open?id=' +
              file.id,
          }));
          schedule.push(...rows);
          return {
            items: week
              ? rows.length
                ? [
                    {
                      id: file.id,
                      citation:
                        file.path +
                        ' · v' +
                        file.version +
                        ' · https://drive.google.com/open?id=' +
                        file.id,
                      text: JSON.stringify({
                        analyzedRows: rows.length,
                        detail: 'weekly.tasks',
                        totals: 'weekly.coverage',
                      }),
                    },
                  ]
                : []
              : rows.map(({ task, citation }) => ({
                  id: file.id,
                  citation,
                  text: JSON.stringify(task),
                })),
            limited:
              links.length < ctx.googleSvn!.length ||
              (!week && matches.length > 12),
          };
        },
      });
  }
  if (q.googleSvnFocus) {
    if (!ctx.googleSvn?.length)
      tasks.push({ source: 'google_svn', scope: 'label', run: unlinked });
    const terms = q.googleSvnFocus;
    for (const g of ctx.googleSvn!.slice(0, 3)) {
      tasks.push({
        source: 'google_svn',
        scope: 'label',
        run: async () => {
          const data = await review.inspect(tokenHash, actor.id, {
            bindingId: g.bindingId,
            focus: terms,
          });
          checks.push(
            async () => !!(await review.grant(tokenHash, g.bindingId)),
          );
          const hits = rank(
            data.items.filter((x) => x.relevant && !x.folder),
            terms,
            (x) => [x.path, x.pairedPath].join(' '),
          );
          return {
            limited:
              data.nextOffset !== null || hits.length > 5 || data.hasExclusions,
            items: hits.slice(0, 5).map((x) => ({
              id: g.bindingId,
              citation: g.folder + '/' + x.path,
              metadataOnly: true,
              text: JSON.stringify({
                path: x.path,
                status: x.status,
                reason: x.reason,
                pairedPath: x.pairedPath,
                side: x.side,
                svn: g.directory,
                checkedAt: data.checkedAt,
              }),
            })),
          };
        },
      });
    }
  }
  if (q.myboxFilename) {
    const query = q.myboxFilename;
    tasks.push({
      source: 'mybox',
      scope: 'label',
      run: async () => {
        const roots = async () =>
          (await box.list(actor)).filter((r) =>
            r.labels.some((l) => l.name === label.name),
          );
        const folders = await roots();
        if (!folders.length) return unlinked();
        const pages = await Promise.all(
          folders.slice(0, 3).map(async (f) => {
            const page = await box.browse(actor, {
              drive: f.drive,
              root: f.root,
              query,
            });
            const files = page.entries.filter((e) => !e.folder);
            const items = await Promise.all(
              files.slice(0, 2).map(async (e) => {
                const id = [f.drive, f.root, e.id].join('/');
                const citation = f.name + '/' + e.name;
                if (
                  !f.readOriginal ||
                  !e.name.match(/\.(txt|md|csv)$/i) ||
                  Number(e.size) > 64000
                )
                  return { id, citation, text: e.name, metadataOnly: true };
                const { content } = await box.read(actor, {
                  drive: f.drive,
                  root: f.root,
                  item: e.id,
                  encoding: 'text',
                });
                return {
                  id,
                  citation,
                  text: content.slice(0, 1200),
                  metadataOnly: false,
                };
              }),
            );
            return { items, more: !!page.cursor || files.length > 2 };
          }),
        );
        checks.push(
          async () => JSON.stringify(await roots()) === JSON.stringify(folders),
        );
        return {
          items: pages.flatMap((p) => p.items),
          limited: folders.length > 3 || pages.some((p) => p.more),
        };
      },
    });
  }
  // Workbook permission never implies permission to query another service.
  if (week && !mappingOnly) {
    tasks.push({
      source: 'mail',
      scope: 'keyword_only',
      run: () => weeklyMail(week, names, mail, actor.id, tokenHash, checks),
    });
    const links = ctx.googleSvn ?? [];
    if (!links.length)
      tasks.push({ source: 'svn', scope: 'label', run: unlinked });
    let queue = Promise.resolve();
    for (const g of links.slice(0, 3)) {
      tasks.push({
        source: 'svn',
        scope: 'label',
        run: async () => {
          const pending = queue.then(() =>
            review.history(tokenHash, actor.id, g.bindingId),
          );
          queue = pending.then(
            () => {},
            () => {},
          );
          const log = await pending;
          if (!log) return unlinked();
          checks.push(log.valid);
          const hits = log.entries.filter((e) => within(week, e.date));
          return {
            limited:
              links.length > 3 ||
              log.entries.length >= 20 ||
              hits.length > 10 ||
              hits.some((e) => e.message.length > 500),
            items: hits.slice(0, 10).map((e) => ({
              id: g.bindingId + '/' + e.revision,
              citation: log.path + ' · r' + e.revision + ' · ' + e.date,
              text: [e.author, e.message.slice(0, 500)].join(' · '),
            })),
          };
        },
      });
    }
  }
  const gl = week
    ? {
        kind: 'issues' as const,
        terms: [],
        project: undefined,
        date: undefined,
      }
    : q.gitlab;
  const verify = week?.verifyIssues;
  const selected = verify?.project;
  const projects = gl
    ? ctx.gitlab!.filter((p) =>
        selected
          ? [p.path, p.path.split('/').pop()].includes(selected)
          : !gl.project || norm(p.path).includes(norm(gl.project)),
      )
    : [];
  if (verify && projects.length !== 1)
    return {
      status: 'select_project',
      nextAction:
        'Select one authorized project by its full path before checking issue numbers.',
      matches: ctx.gitlab!.map((p) => p.path),
      sources: [],
    };
  if (gl) {
    if (!projects.length)
      tasks.push({
        source: 'gitlab',
        scope: 'label',
        run: ctx.gitlab?.length ? async () => ({ items: [] }) : unlinked,
      });
    // GitLab permits two active reads. Share both slots across all linked
    // projects and search terms, without blocking the Drive or mail tasks.
    const slots = [Promise.resolve(), Promise.resolve()];
    function issueRead<T>(read: () => Promise<T>) {
      const next = slots.shift()!.then(read);
      slots.push(
        next.then(
          () => {},
          () => {},
        ),
      );
      return next;
    }
    for (const p of projects.slice(0, 3)) {
      tasks.push({
        source: 'gitlab',
        scope: 'label',
        run: async () => {
          // Search linked projects by the caller's terms. Never forward
          // private workbook values or email text to the GitLab server.
          const focused = !week && wbs && gl.kind === 'issues';
          const numbers = verify ? [...new Set(verify.numbers)] : undefined;
          const queries = numbers
            ? numbers.map(() => undefined)
            : focused
              ? [...new Set(gl.terms)].slice(0, 2)
              : [undefined];
          const attempts = await Promise.allSettled(
            queries.map((query, index) =>
              issueRead(() =>
                git.read(
                  actor,
                  numbers
                    ? {
                        bindingId: p.bindingId,
                        kind: 'issue',
                        iid: numbers[index],
                      }
                    : { bindingId: p.bindingId, kind: gl.kind, query },
                  true,
                  !!week,
                ),
              ),
            ),
          );
          const pages = attempts.flatMap((a) =>
            a.status === 'fulfilled' ? [a.value] : [],
          );
          if (!pages.length)
            return { items: [], unavailable: true, limited: true };
          const all = pages.flatMap((page) => page.items) as Record<
            string,
            unknown
          >[];
          if (week) {
            const hits = numbers
              ? all.filter((r) => numbers.includes(Number(r.iid)))
              : all.filter(
                  (r) =>
                    [r.updated_at, r.created_at, r.closed_at, r.due_date].some(
                      (v) => within(week, v),
                    ) ||
                    (r.state === 'opened' &&
                      typeof r.due_date === 'string' &&
                      r.due_date < week.start),
                );
            const reviews = new Map<number, Implementation>();
            if (numbers)
              await Promise.all(
                hits.map((r) =>
                  issueRead(async () => {
                    const iid = Number(r.iid);
                    try {
                      reviews.set(
                        iid,
                        await git.implementation(
                          actor,
                          p.bindingId,
                          label.id,
                          iid,
                        ),
                      );
                    } catch {
                      reviews.set(iid, {
                        implementation: 'unverified',
                        requiresReview: true,
                        reason: 'lookup_failed',
                      });
                    }
                  }),
                ),
              );
            return {
              limited:
                (numbers !== undefined && numbers.length !== hits.length) ||
                projects.length > 3 ||
                pages.some((p) => !!p.nextPage) ||
                hits.length > 10 ||
                hits.some(
                  (r) => r.truncated || String(r.text ?? '').length > 700,
                ),
              items: hits.slice(0, 10).map((r) => ({
                id: p.bindingId + '/' + r.iid,
                implementation: reviews.get(Number(r.iid)),
                citation: p.origin + '/' + p.path + '/-/issues/' + r.iid,
                signals: issueSignals(
                  String(r.title ?? ''),
                  String(r.text ?? ''),
                ),
                issue: {
                  state: String(r.state),
                  due: typeof r.due_date === 'string' ? r.due_date : null,
                  overdue:
                    r.state === 'opened' &&
                    typeof r.due_date === 'string' &&
                    r.due_date < week.end,
                },
                text: JSON.stringify({
                  title: r.title,
                  state: r.state,
                  created: r.created_at,
                  updated: r.updated_at,
                  closed: r.closed_at,
                  due: r.due_date,
                  description: String(r.text ?? '').slice(0, 700),
                }),
              })),
            };
          }
          const rows = focused
            ? [...new Map(all.map((r) => [r.iid, r])).values()]
            : all;
          if (focused)
            rows.sort((a, b) => {
              const score = (r: Record<string, unknown>) =>
                gl.terms.filter((term) =>
                  norm(String(r.title)).includes(norm(term)),
                ).length;
              return score(b) - score(a);
            });
          const hits = rank(
            rows.filter(
              (r) =>
                !gl.date ||
                String(r.committed_date ?? r.created_at).startsWith(gl.date),
            ),
            gl.terms,
            (r) => [r.title, r.text].join(' '),
          );
          // Preserve evidence from each requested issue topic. Ranking by
          // recency alone can omit a second topic from the three-item budget.
          if (focused) {
            const preferred = queries.flatMap((term) => {
              if (!term) return [];
              const row =
                hits.find((x) => norm(String(x.title)).includes(norm(term))) ??
                hits.find((x) => norm(String(x.text)).includes(norm(term)));
              return row ? [row] : [];
            });
            hits.splice(0, hits.length, ...new Set([...preferred, ...hits]));
          }
          return {
            limited:
              pages.length !== queries.length ||
              pages.some((page) => !!page.nextPage) ||
              (focused && gl.terms.length > queries.length) ||
              hits.length > 3 ||
              hits.some(
                (x) => x.truncated || String(x.text ?? '').length > 1400,
              ),
            items: hits.slice(0, 3).map((r) => {
              const id = String(gl.kind === 'commits' ? r.id : r.iid);
              const kind = gl.kind === 'commits' ? 'commit' : gl.kind;
              return {
                id: p.bindingId + '/' + id,
                citation: p.origin + '/' + p.path + '/-/' + kind + '/' + id,
                text: [
                  r.committed_date ?? r.created_at,
                  r.title,
                  r.state,
                  r.text,
                ]
                  .filter(Boolean)
                  .join('\n')
                  .slice(0, 1600),
              };
            }),
          };
        },
      });
    }
  }
  const m = q.mail;
  if (m)
    tasks.push({
      source: 'mail',
      scope: 'keyword_only',
      run: async () => {
        const accounts = async () =>
          (await mail.list(actor.id, true, tokenHash)).filter(
            (a) =>
              a.provider === m.provider &&
              (!m.connectionId || a.id === m.connectionId),
          );
        const options = await accounts();
        if (options.length !== 1)
          return {
            items: [],
            needsSelection: options.length > 1,
            unavailable: !options.length,
          };
        const connectionId = options[0].id;
        const folder = 'INBOX';
        const search = async (query: string) =>
          mail.search(
            actor.id,
            { connectionId, folder, query, since: m.since, limit: 30 },
            true,
          );
        let found = await search(label.name);
        let hits = rankedMail(found.messages, m.terms);
        let limited = found.totalMatches > 30;
        for (const alias of names.slice(1, 3)) {
          if (hits.length) break;
          found = await search(alias);
          limited ||= found.totalMatches > 30;
          hits = rankedMail(found.messages, m.terms);
        }
        limited ||= !hits.length && names.length > 3;
        const items = await Promise.all(
          hits.slice(0, 2).map(async (msg) => {
            const { uid, messageRef } = msg;
            const { uidValidity } = found;
            const r = await mail.read(
              actor.id,
              { connectionId, folder, uid, uidValidity, messageRef },
              true,
            );
            if (r.subject !== msg.subject) throw new Error('changed');
            return {
              id: [
                connectionId,
                folder,
                uidValidity,
                uid,
                messageRef ?? '',
              ].join('/'),
              citation: [
                m.provider,
                folder,
                r.date,
                r.subject,
                'UID ' + uid,
                'UIDVALIDITY ' + uidValidity,
              ].join(' · '),
              text: r.text.slice(0, 1800),
              truncated: r.truncated || r.text.length > 1800,
            };
          }),
        );
        checks.push(async () => {
          const now = await accounts();
          return now.length === 1 && now[0].id === connectionId;
        });
        return {
          items,
          limited: limited || hits.length > 2 || items.some((x) => x.truncated),
        };
      },
    });
  const sources = await parallelEvidence(tasks);
  // No partial results after a binding, team membership, root or label changes.
  const current = await git.context(actor, q.label);
  const grants = (c: typeof ctx) =>
    JSON.stringify([
      c.label,
      c.googleSvn?.map((x) => [x.bindingId, x.folder, x.directory]).sort(),
      c.gitlab
        ?.map((x) => [
          x.bindingId,
          x.connectionId,
          x.projectId,
          x.path,
          x.origin,
        ])
        .sort(),
    ]);
  if (
    !current.label ||
    grants(ctx) !== grants(current) ||
    !(await Promise.all(checks.map((check) => check()))).every(Boolean)
  )
    throw new Error('scope changed');
  if (teamHits.length) {
    const valid = await teamRows(teamHits.map((h) => h.fileId));
    if (
      teamHits.some(
        (h) =>
          !valid.some(
            (r) =>
              r.id === h.fileId &&
              r.revision === h.revision &&
              r.linked !== h.outside,
          ),
      )
    )
      throw new Error('team changed');
  }
  const report = week ? weeklyReport(week, schedule, sources) : undefined;
  const trace = mcpTrace.getStore();
  if (trace) {
    if (report)
      trace.weeklyCoverage = {
        rows: report.coverage.analyzedRows,
        examples: report.tasks.length,
        delayed: report.coverage.delayed,
        check: report.coverage.needsProgressCheck,
        requests: report.replies.length,
      };
    recordMcpEvidence(teamHits);
    trace.labelSources = sources.map(
      ({ source, scope, status, ms, limited, items }) => ({
        source,
        scope,
        status,
        ms,
        limited,
        evidence: items.map((e) => ({
          idHash: digest(e.id),
          citationHash: digest(e.citation),
          textHash: digest(e.text),
          metadataOnly: !!e.metadataOnly,
        })),
      }),
    );
  }
  return {
    label: label.name,
    ...(report && {
      weekly: report,
      nextAction:
        'answer_now: Use the full weekly.coverage totals and cite the selected task cells. Do not repeat this call to expand rows or recheck missing links, mail, counts or limitations. Report gaps as unconfirmed.',
    }),
    ...(!week &&
      wbs && {
        asOf: wbs.asOf,
        comparison: reconcileWbs(schedule, sources, wbs.terms),
      }),
    notices: sources
      .filter((s) => s.status === 'not_linked')
      .map(({ source }) => ({
        source,
        reason: 'no_accessible_label_link',
        nextAction:
          source === 'wbs'
            ? 'select_workbook_in_google_plugin'
            : source === 'svn'
              ? 'allow_svn_history_in_google_plugin'
              : source === 'team'
                ? q.includeOutsideTeam
                  ? 'report_outside_team_separately'
                  : 'suggest_label_management_or_request_outside_search'
                : 'check_plugin_grant_and_label',
      })),
    answerFormat: verify
      ? 'Use weekly.issueMapping.review. Distinguish WBS tracking gaps, explicit reported implementation gaps, and pending acceptance. Cite MR, target source lines and validation evidence separately. Report manual checks and failures. Neither merged nor missing evidence proves completion or absence. MR notes are reported results, not live test execution. Do not infer deployment. Explicit issue IDs are checked regardless of week.'
      : mappingOnly
        ? 'Use weekly.coverage totals and group every GitLab issue by issueMapping status. Cite the matching sheet row and issue. An unmapped issue is not proof of omitted implementation.'
        : week
          ? 'Answer now in up to 10 short rows. Group by weekly progress, delayed or missing work, and pending replies. Cite aggregate totals from coverage, not the number of detail rows. Cite every statement using exact references and WBS cells. Distinguish evidence from leads. Do not infer a weekly change from a current percentage. Report unconfirmed and limited sources.'
          : wbs
            ? 'Answer immediately in at most 5 short lines when requested evidence is present. Cite the workbook and common column letters once. Do not repeat the mail lookup for a date or a reply already in the supplied thread. Use one short row per task (sheet/row, dates, role, planned vs reported rate, risk), then one line for issue numbers and one for dated mail. Cite shared column letters once. No duplicate references. A possible omission is not a reason to repeat searches.'
            : 'Use one short line per requested source with fact, exact reference and pending check. No preamble, duplicate summary or separate reference list. State missing links once. Do not broaden scope.',
    sources,
    elapsedMs: Math.round(performance.now() - started),
    googleSvnBindings:
      q.googleSvnFocus || wbs ? ctx.googleSvn!.length : undefined,
    gitlabBindings: gl ? projects.length : undefined,
    bindingLimit: 3,
    scopeNote: mappingOnly
      ? 'Selected WBS and linked GitLab issues only. GitLab is limited to recent updates. Ignore other services.'
      : week
        ? 'Team documents and WBS are reference snapshots. SVN covers the latest 20 log entries per granted path. GitLab uses the first page ordered by last update. Only current issue states are available. Company INBOX searches subjects and current body text for project anchors, not a label binding. Sent checks cover direct replies only.'
        : 'Mail is an INBOX keyword match only. Google/SVN shows changed paths only. GitLab checks the latest page. No match is not proof of absence.',
  };
}
