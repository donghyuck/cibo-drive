import { z } from 'zod';
import type { personalMail } from './personal-mail.js';
import type { wbsTasks } from './wbs.js';
import { reconcileWbs } from './wbs.js';

export const weeklyInput = z
  .object({
    start: z.iso.date(),
    end: z.iso.date(),
    sheet: z.string().trim().min(1).max(100).optional(),
    connectionId: z.uuid().optional(),
  })
  .strict()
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
  const found = new Map<
    number,
    Parameters<Mail['read']>[1] & { subject: string }
  >();
  let limited = names.length > 3;
  for (const query of names.slice(0, 3)) {
    const page = await mail.search(
      owner,
      { connectionId, folder: 'INBOX', query, since, limit: 30 },
      true,
    );
    limited ||= page.totalMatches > 30;
    for (const msg of page.messages) {
      if (!within(week, msg.date) || !subjectMatch(msg.subject, names))
        continue;
      found.set(msg.uid, {
        connectionId,
        folder: 'INBOX',
        uid: msg.uid,
        uidValidity: page.uidValidity,
        messageRef: msg.messageRef,
        subject: msg.subject,
      });
    }
  }
  const selected = [...found.values()]
    .sort((a, b) => b.uid - a.uid)
    .slice(0, 6);
  const requests = [];
  for (const { subject, ...ref } of selected) {
    const r = await mail.read(owner, ref, true);
    if (subject !== r.subject || !within(week, r.date))
      throw Error('changed message');
    const text = r.text.slice(0, 1600);
    limited ||= r.truncated || r.text.length > text.length;
    const recipients = (r.replyTo?.length ? r.replyTo : r.from).flatMap((a) =>
      a ? [a.toLowerCase()] : [],
    );
    const date = new Date(String(r.date)).toISOString();
    const current = text.split(
      /^(?:>|-{2,}\s*(?:Original Message|Forwarded message)|On .+wrote:|보낸 사람:)/im,
    )[0];
    const request =
      /요청|부탁|회신\s*(?:바랍|주세|해)|해\s*주세|please|could you|request|[?？]/i.test(
        (/^\s*(re|fw|fwd|답장|전달)\s*:/i.test(subject) ? '' : subject) +
          ' ' +
          current,
      );
    requests.push({
      ref,
      subject,
      text: current.trim(),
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
  const items = requests.map(({ ref, subject, text, date, request }) => {
    const reply = request
      ? (replies.shift() ?? { status: 'unconfirmed' as const })
      : undefined;
    return {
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
  });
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
    issue?: { overdue: boolean };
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
  const tasks = plans.map(({ task: t, citation }, i) => ({
    id: t.id,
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
    cells: t.cells,
    links: comparison.rows[i].links,
  }));
  const requests = scoped
    .filter((s) => s.source === 'mail')
    .flatMap((s) => s.items.filter((x) => x.request));
  const linked = new Set(tasks.flatMap((t) => t.links.map((l) => l.reference)));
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
  return {
    start: week.start,
    end: week.end,
    timeZone: 'Asia/Seoul',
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
    rule: 'WBS is a current snapshot, not a historical percentage. A commit or issue closure alone does not prove completion. Mail subject matches are leads only. No direct reply found is not proof of no response. Verify possible omissions against the returned rows and cite sources.',
  };
}
