import type { Implementation } from './implementation-review.js';
import { z } from 'zod';
import type { personalMail } from './personal-mail.js';
import type { wbsTasks } from './wbs.js';
import { reconcileWbs } from './wbs.js';

const clue = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const weeklyInput = z
  .object({
    mode: z
      .literal('wbs_gitlab')
      .optional()
      .describe(
        'Set wbs_gitlab for WBS and GitLab only. No team documents, mail or SVN.',
      ),
    verifyIssues: z
      .object({
        project: z.string().trim().min(1).max(512).optional(),
        numbers: z.array(z.number().int().positive().safe()).min(1).max(3),
      })
      .strict()
      .optional()
      .describe(
        'Only for implementation checks. Exact linked project path or unique repository name, and 1–3 issue numbers.',
      ),
    start: z.iso.date(),
    end: z.iso.date(),
    sheet: z.string().trim().min(1).max(100).optional(),
    connectionId: z.uuid().optional(),
    projectName: clue
      .optional()
      .describe('Full project name supplied by the user'),
    abbreviations: z
      .array(clue)
      .max(3)
      .optional()
      .describe('Known project abbreviations, never guess'),
    keywords: z
      .array(clue)
      .max(4)
      .optional()
      .describe('Distinctive project topic phrases, not generic requests'),
  })
  .strict()
  .refine(
    (v) => !v.verifyIssues || v.mode === 'wbs_gitlab',
    'Implementation checks require wbs_gitlab mode',
  )
  .refine(
    ({ start, end }) =>
      start <= end && Date.parse(end) - Date.parse(start) <= 6 * 86400000,
    'Use 1–7 consecutive calendar dates, inclusive (Asia/Seoul).',
  );
export type Week = z.infer<typeof weeklyInput>;

export function dayKst(value: unknown) {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value))
    return value;
  const time = +new Date(String(value));
  return Number.isFinite(time)
    ? new Date(time + 9 * 3600000).toISOString().slice(0, 10)
    : '';
}
export function within(week: Week, value: unknown) {
  const day = dayKst(value);
  return day >= week.start && day <= week.end;
}

function subjectMatch(subject: string, labels: string[]) {
  const text = subject.normalize('NFC').toLowerCase();
  return labels.some((name) => {
    const literal = name
      .trim()
      .normalize('NFC')
      .toLowerCase()
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return (
      literal &&
      new RegExp(
        '(^|[^\\p{L}\\p{N}])' + literal + '(?=$|[^\\p{L}\\p{N}])',
        'u',
      ).test(text)
    );
  });
}

type Mail = ReturnType<typeof personalMail>;
export async function weeklyMail(
  week: Week,
  names: string[],
  mail: Mail,
  owner: string,
  token: string,
  checks: Array<() => Promise<boolean>>,
) {
  const accounts = async () =>
    (await mail.list(owner, true, token)).filter(
      (a) =>
        a.provider === 'bizbee' &&
        (!week.connectionId || a.id === week.connectionId),
    );
  const options = await accounts();
  if (options.length !== 1)
    return {
      items: [],
      needsSelection: options.length > 1,
      unavailable: !options.length,
    };
  const { id: connectionId, address } = options[0];
  checks.push(async () => {
    const now = await accounts();
    return (
      now.length === 1 &&
      now[0].id === connectionId &&
      now[0].address === address
    );
  });
  // IMAP SINCE uses the server calendar. Recheck envelope dates in KST.
  const since = new Date(Date.parse(week.start) - 86400000)
    .toISOString()
    .slice(0, 10);
  const anchors = [
    ...new Set([
      ...names,
      ...(week.projectName ? [week.projectName] : []),
      ...(week.abbreviations ?? []),
    ]),
  ];
  const keywords = [...new Set(week.keywords ?? [])];
  const queries = [
    ...new Set([
      names[0],
      week.projectName,
      ...(week.abbreviations ?? []),
      ...keywords,
      ...names.slice(1),
    ]),
  ].filter((s): s is string => !!s);
  // Search TEXT in one mailbox session. A broad keyword hit alone cannot establish scope.
  const before = new Date(Date.parse(week.end) + 2 * 86400000)
    .toISOString()
    .slice(0, 10);
  const page = await mail.search(
    owner,
    { connectionId, folder: 'INBOX', since, limit: 50 },
    true,
    { queries: queries.slice(0, 12), before },
  );
  let limited = queries.length > 12 || page.totalMatches > 50;
  const found = new Map(
    page.messages.filter((m) => within(week, m.date)).map((m) => [m.uid, m]),
  );
  const selected = [...found.values()]
    .sort(
      (a, b) =>
        Number(subjectMatch(b.subject, anchors)) -
          Number(subjectMatch(a.subject, anchors)) || b.uid - a.uid,
    )
    .slice(0, 12);
  const requests = [];
  for (const { subject, uid, messageRef } of selected) {
    const ref = {
      connectionId,
      folder: 'INBOX',
      uid,
      uidValidity: page.uidValidity,
      messageRef,
    };
    const r = await mail.read(owner, ref, true);
    if (subject !== r.subject || !within(week, r.date)) {
      limited = true;
      continue;
    }
    const text = r.text;
    const recipients = (r.replyTo?.length ? r.replyTo : r.from).flatMap((a) =>
      a ? [a.toLowerCase()] : [],
    );
    const date = new Date(String(r.date)).toISOString();
    const current = text.split(
      /^(?:>|-{2,}\s*(?:Original Message|Forwarded message)|On .+wrote:|보낸 사람:)/im,
    )[0];
    const inSubject = subjectMatch(subject, anchors);
    const inBody = subjectMatch(current, anchors);
    const topics = keywords.filter((k) =>
      (subject + ' ' + current)
        .normalize('NFC')
        .toLowerCase()
        .includes(k.normalize('NFC').toLowerCase()),
    );
    if (!inSubject && !inBody) {
      limited ||= !!r.truncated;
      continue;
    }
    limited ||= !!r.truncated || current.length > 1600;
    const request =
      /요청|부탁|회신\s*(?:바랍|주세|해)|해\s*주세|please|could you|request|[?？]/i.test(
        (/^\s*(re|fw|fwd|답장|전달)\s*:/i.test(subject) ? '' : subject) +
          ' ' +
          current.replace(/https?:\/\/\S+/gi, ''),
      );
    const position = inSubject
      ? 0
      : Math.max(
          0,
          ...anchors.map((a) => current.toLowerCase().indexOf(a.toLowerCase())),
        );
    const start = Math.max(0, position - 480);
    requests.push({
      matchedBy: inSubject ? 'subject' : 'body',
      topics,
      ref,
      subject,
      text: current.slice(start, start + 1600).trim(),
      date,
      request,
      header: { recipients, messageId: r.messageId, date },
    });
  }
  let replies: Awaited<ReturnType<Mail['replies']>> = [];
  const targets = requests.filter((r) => r.request);
  if (targets.length)
    try {
      replies = await mail.replies(
        owner,
        connectionId,
        address,
        targets.map((t) => t.header),
        week.end,
      );
    } catch {
      limited = true;
    }
  const items = requests.map(
    ({ ref, subject, text, date, request, matchedBy, topics }) => {
      const reply = request
        ? (replies.shift() ?? { status: 'unconfirmed' as const })
        : undefined;
      return {
        matchedBy,
        topics,
        id: [connectionId, 'INBOX', ref.uidValidity, ref.uid].join('/'),
        citation: [
          'bizbee',
          'INBOX',
          date,
          subject,
          'UID ' + ref.uid,
          'UIDVALIDITY ' + ref.uidValidity,
        ].join(' · '),
        text: subject + '\n' + text,
        request,
        reply,
      };
    },
  );
  return {
    items,
    limited:
      limited ||
      found.size > selected.length ||
      items.some((x) => x.reply?.status === 'unconfirmed'),
  };
}

type Plan = { task: ReturnType<typeof wbsTasks>[number]; citation: string };
type Source = {
  source: string;
  scope: string;
  status: string;
  limited: boolean;
  items: Array<{
    id: string;
    citation: string;
    text: string;
    implementation?: Implementation;
    issue?: { overdue: boolean };
    signals?: import('./issue-mapping.js').IssueSignals;
    request?: boolean;
    reply?: { status: string; citation?: string };
  }>;
};
export function weeklyReport(week: Week, plans: Plan[], sources: Source[]) {
  const scoped = sources.filter(
    (s) =>
      s.scope === 'label' ||
      (s.source === 'mail' && s.scope === 'keyword_only'),
  );
  const comparison = reconcileWbs(plans, scoped, [], true);
  const all = plans.map(({ task: t, citation }, i) => ({
    id: t.id,
    parent: t.parent,
    isParent: t.isParent,
    name: t.name,
    owner: t.owner,
    start: t.start,
    due: t.due,
    done: t.done,
    planned: t.planned,
    actual: t.actual,
    status: t.status,
    missing: t.missing,
    completedThisWeek: within(week, t.done),
    dueThisWeek: within(week, t.due),
    citation,
    sheet: t.sheet,
    row: t.row,
    cells: t.cells,
    links: comparison.rows[i].links,
  }));
  const requests = scoped
    .filter((s) => s.source === 'mail')
    .flatMap((s) => s.items.filter((x) => x.request));
  const linked = new Set(all.flatMap((t) => t.links.map((l) => l.reference)));
  const issueMatches = scoped
    .filter((s) => s.source === 'gitlab')
    .flatMap((s) =>
      s.items.map((issue) => {
        const candidates = all.flatMap((t) =>
          t.links
            .filter(
              (l) => l.source === 'gitlab' && l.reference === issue.citation,
            )
            .map((l) => ({
              wbs: t.id,
              sheet: t.sheet,
              row: t.row,
              parent: t.parent?.id,
              match: l.match,
              reasons: l.overlap,
              citation: t.citation,
            })),
        );
        const priority = [
          'wbs_id',
          'identifier',
          'title',
          'screen',
          'feature',
          'scope',
        ];
        const best = priority.find((kind) =>
          candidates.some((c) => c.match === kind),
        );
        const chosen = candidates.filter((c) => c.match === best);
        return {
          reference: issue.citation,
          implementation: issue.implementation,
          ids: issue.signals?.ids.slice(0, 10),
          confidence: !best
            ? 'unmapped'
            : chosen.length > 1
              ? 'ambiguous'
              : best === 'screen'
                ? 'screen_match'
                : best === 'feature'
                  ? 'similar_function'
                  : best === 'scope'
                    ? 'broader_scope'
                    : 'direct',
          candidates: chosen.slice(0, 3),
          moreCandidates: chosen.length > 3,
        };
      }),
    );
  const hasWbs =
    plans.length > 0 &&
    scoped.some((s) => s.source === 'wbs') &&
    !scoped.some((s) => s.source === 'wbs' && (s.limited || s.status !== 'ok'));
  const unmatched = scoped.flatMap((s) =>
    s.items
      .filter(
        (x) =>
          (s.source === 'gitlab' || (s.source === 'mail' && x.request)) &&
          !linked.has(x.citation),
      )
      .map((x) => x.citation),
  );
  // Compare every recognized schedule row before bounding the display payload.
  // Give linked rows, this week's milestones and real delays independent slots.
  const delayed = all.filter((t) => t.status === 'past_due_incomplete');
  const needs = all.filter((t) => t.status === 'past_due_needs_confirmation');
  const due = all.filter((t) => t.dueThisWeek);
  const done = all.filter((t) => t.completedThisWeek);
  const linkedRows = all.filter((t) => t.links.length);
  const prioritized = [delayed, due, done, linkedRows, needs, all];
  const selected = new Set<(typeof all)[number]>();
  for (let i = 0; i < all.length && selected.size < 24; i++) {
    for (const list of prioritized)
      if (list[i] && selected.size < 24) selected.add(list[i]);
  }
  const tasks = [...selected];
  const coverage = {
    analyzedRows: all.length,
    parentRows: all.filter((t) => t.isParent).length,
    detailRows: tasks.length,
    allLinkedWorkbooksRead: hasWbs,
    completedThisWeek: done.length,
    dueThisWeek: due.length,
    delayed: delayed.length,
    needsProgressCheck: needs.length,
    linkedRows: linkedRows.length,
    missingOwner: all.filter((t) => !t.owner).length,
    missingDue: all.filter((t) => !t.due).length,
    missingProgress: all.filter((t) => t.actual === null).length,
    sheets: [...new Set(all.map((t) => t.sheet))].map((sheet) => {
      const rows = all.filter((t) => t.sheet === sheet).map((t) => t.row);
      return {
        sheet,
        count: rows.length,
        first: Math.min(...rows),
        last: Math.max(...rows),
      };
    }),
    note: 'Counts include parent rows. Use these totals, not the selected examples. A blank actual is not a confirmed delay.',
  };
  return {
    start: week.start,
    end: week.end,
    timeZone: 'Asia/Seoul',
    coverage,
    issueMatches,
    tasks,
    completedThisWeek: tasks
      .filter((t) => t.completedThisWeek)
      .map((t) => t.citation),
    dueThisWeek: tasks.filter((t) => t.dueThisWeek).map((t) => t.citation),
    delayed: tasks
      .filter((t) => t.status === 'past_due_incomplete')
      .map((t) => t.citation),
    needsProgressCheck: tasks
      .filter((t) => t.status === 'past_due_needs_confirmation')
      .map((t) => t.citation),
    overdueIssues: scoped
      .filter((s) => s.source === 'gitlab')
      .flatMap((s) =>
        s.items.filter((i) => i.issue?.overdue).map((i) => i.citation),
      ),
    missingFields: tasks
      .filter((t) => t.missing.length)
      .map((t) => ({ citation: t.citation, fields: t.missing })),
    possibleOmissions: hasWbs ? unmatched : [],
    unmappedWithoutFullWbs: hasWbs ? [] : unmatched,
    replies: requests.map((r) => ({
      request: r.citation,
      status: r.reply?.status ?? 'unconfirmed',
      sent: r.reply?.citation,
    })),
    partial: comparison.partial,
    rule: 'WBS is a current snapshot, not a historical percentage. A commit or issue closure alone does not prove completion. Mail subject and body matches are leads only. No direct reply found is not proof of no response. Verify possible omissions against the returned rows and cite sources.',
  };
}

// Keep the weekly MCP payload small without discarding evidence during matching.
// Each citation occurs once. Keep source metadata ahead of lower-priority examples.
export function weeklyDelivery(
  report: ReturnType<typeof weeklyReport>,
  sources: Source[],
) {
  const refs = new Map<string, number>();
  const ref = (s: string) => {
    if (!refs.has(s)) refs.set(s, refs.size + 1);
    return refs.get(s)!;
  };
  const clip = (s: string, n: number) =>
    s.length > n ? s.slice(0, n) + '…' : s;
  const evidence = sources.map((s) => ({
    source: s.source,
    status: s.status,
    scope: s.scope,
    limited: s.limited,
    items: s.items.map((x) => {
      const base = { ref: ref(x.citation), citation: x.citation };
      if (s.source === 'gitlab' && x.issue) {
        const row = JSON.parse(x.text);
        return {
          ...base,
          title: clip(String(row.title), 100),
          state: row.state,
          updated: dayKst(row.updated),
          closed: dayKst(row.closed),
          due: row.due,
          overdue: x.issue.overdue,
        };
      }
      if (s.source === 'wbs') return base;
      return {
        ...base,
        text: clip(x.text, s.source === 'svn' ? 220 : 650),
        request: x.request,
        reply: x.reply,
      };
    }),
  }));
  const books = sources
    .filter((s) => s.source === 'wbs')
    .flatMap((s) => s.items);
  const refForBook = (citation: string) => {
    const file = books.find((x) => citation.endsWith('id=' + x.id));
    return file ? ref(file.citation) : citation;
  };
  const { start, end, timeZone, coverage, partial } = report;
  const weekly = {
    start,
    end,
    timeZone,
    coverage: { ...coverage },
    partial,
    issueMapping: report.issueMatches.map((m) => ({
      ref: ref(m.reference),
      status: m.confidence,
      ...(m.implementation && {
        review: m.implementation,
        tracking: !coverage.allLinkedWorkbooksRead
          ? 'wbs_unverified'
          : m.confidence === 'direct'
            ? 'linked'
            : m.confidence === 'unmapped' &&
                m.implementation.implementation === 'source_verified'
              ? 'wbs_link_missing'
              : 'verify_mapping',
      }),
      ids: m.ids,
      candidates: m.candidates.map((c) => ({
        wbs: c.wbs,
        parent: c.parent,
        book: refForBook(c.citation),
        row: c.sheet + '!' + c.row,
        by: c.match,
        reason: c.reasons.slice(0, 4),
      })),
      ...(m.moreCandidates ? { more: true } : {}),
    })),
    possibleOmissionRefs: report.possibleOmissions.map(ref),
    unverifiedRefs: report.unmappedWithoutFullWbs.map(ref),
    tasks: report.tasks.map((t) => {
      const cell = (key: string) => t.cells[key]?.split('!').pop();
      return {
        book: refForBook(t.citation),
        sheet: t.sheet,
        row: t.row,
        id: t.id,
        name: clip(t.name, 90),
        owner: t.owner,
        due: t.due,
        done: t.done,
        actual: t.actual,
        planned: t.planned,
        status: t.status,
        cells: {
          due: cell('due'),
          done: cell('done'),
          actual: cell('progress'),
        },
        ...(t.links.length
          ? { links: t.links.map((l) => ref(l.reference)) }
          : {}),
      };
    }),
  };
  // A presentation limit must never change the full counts or create omissions.
  const budget = 10500;
  let size = JSON.stringify({ sources: evidence, weekly }).length;
  while (weekly.tasks.length > 3 && size > budget) {
    size -= JSON.stringify(weekly.tasks.pop()).length;
  }
  weekly.coverage.detailRows = weekly.tasks.length;
  return { sources: evidence, weekly };
}
