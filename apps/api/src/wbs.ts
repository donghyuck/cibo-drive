import { issueSignals, taskSignals, suggest } from './issue-mapping.js';
export type SheetRow = {
  sheet: string;
  row: number;
  cells: Record<string, string>;
  epoch: boolean;
};
const normalize = (s: string) =>
  s.normalize('NFC').toLowerCase().replace(/\s/g, '');
function date(value: string, epoch: boolean) {
  const iso = value.trim().match(/^(\d{4})[.\/-](\d{1,2})[.\/-](\d{1,2})$/);
  if (iso) {
    const d =
      iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
    return Number.isFinite(Date.parse(d)) &&
      new Date(d).toISOString().startsWith(d)
      ? d
      : null;
  }
  const n = Number(value);
  if (
    !value.trim() ||
    !Number.isFinite(n) ||
    n < (epoch ? 0 : 61) ||
    n > 2900000
  )
    return null;
  return new Date(
    (epoch ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) +
      Math.floor(n) * 86400000,
  )
    .toISOString()
    .slice(0, 10);
}
function percent(value: string) {
  if (!/^\d+(?:\.\d+)?%?$/.test(value.trim())) return null;
  const n = parseFloat(value);
  const pct = value.trim().endsWith('%') || n > 1 ? n : 100 * n;
  return pct <= 100 ? Math.round(pct * 100) / 100 : null;
}

function columns(cells: SheetRow['cells']) {
  const find = (re: RegExp) =>
    Object.keys(cells).find((k) => re.test(normalize(cells[k]))) ?? '';
  return {
    id: find(/^(wbs(id)?|작업id|업무id)$/),
    task: find(/^(작업명|과업명|업무명|task|taskname)$/),
    owner: find(/^(담당자|담당직무|담당|책임자|owner|assignee)$/),
    start: find(/^(계획|예정)?시작(일)?$|^start(date)?$/),
    due: find(
      /^(계획완료일?|종료예정일|계획종료일?|완료예정일|마감일|종료일|due(date)?|finish)$/,
    ),
    done: find(/^실제(완료|종료)일?$/),
    progress: find(
      /^(실제|실적)?(진척률|진행률|공정률)$|^(실적률|progress|%complete)$/,
    ),
    planned: find(/^계획(진척률|진행률|공정률)$/),
    estimate: find(/(산정률|추정률|예상진척률)$/),
    recorded: find(/^기준일$/),
    requirement: find(/^(요구사항|요구)(번호|id)$/),
    screen: find(/^(화면|screen)(번호|id)$/),
    feature: find(/^(기능명|기능|feature)$/),
    criteria: find(/^(완료·?확인기준|완료기준|검사기준|인수기준)$/),
    note: find(/^(비고|설명)$/),
    parent: find(/^(상위업무|상위wbs|parent)(id)?$/),
    kind: find(/^기록구분$/),
  };
}

export function wbsTasks(
  rows: SheetRow[],
  terms: string[],
  asOf: string,
  sheet?: string,
  allTasks = false,
) {
  const headers = new Map<string, SheetRow>();
  const history = new Map<
    string,
    { day: string; actual: number; ref: string; kind: string }
  >();
  const plans = [];
  for (const r of rows) {
    const c = r.cells;
    const labels = Object.values(c).map(normalize);
    if (labels.includes('선행id') && labels.includes('후행id')) {
      headers.delete(r.sheet);
      continue;
    }
    if (columns(c).task) {
      headers.set(r.sheet, r);
      continue;
    }
    const header = headers.get(r.sheet);
    if (!header) continue;
    const h = columns(header.cells);
    const name = c[h.task]?.trim(),
      id = c[h.id]?.trim();
    if (!name || id === '전체') continue;
    const ref = (col: string) => r.sheet + '!' + col + r.row;
    const actual = percent(c[h.progress] ?? '');
    if (h.recorded && !h.due && id && actual !== null) {
      const day = date(c[h.recorded] ?? '', r.epoch);
      const key = id + '|' + normalize(name),
        kind = c[h.kind] ?? '';
      if (
        day &&
        day <= asOf &&
        !/예상|추정|계획/.test(kind) &&
        day > (history.get(key)?.day ?? '')
      )
        history.set(key, { day, actual, ref: ref(h.progress), kind });
      continue;
    }
    if (
      !h.due ||
      (sheet && sheet !== r.sheet) ||
      (!allTasks &&
        !terms.some((t) => normalize(name).includes(normalize(t)) || id === t))
    )
      continue;
    const due = date(c[h.due] ?? '', r.epoch);
    const done = date(c[h.done] ?? '', r.epoch);
    plans.push({
      id,
      name,
      ...(allTasks && {
        signals: taskSignals(
          name,
          [h.requirement, h.screen, h.feature, h.criteria, h.note]
            .map((k) => c[k] ?? '')
            .join(' '),
          c[h.feature],
        ),
        parentId:
          c[h.parent]?.trim() ||
          (id?.includes('.') ? id.slice(0, id.lastIndexOf('.')) : undefined),
      }),
      sheet: r.sheet,
      row: r.row,
      owner: c[h.owner] ?? null,
      ownerColumn: header.cells[h.owner],
      start: date(c[h.start] ?? '', r.epoch),
      due,
      done,
      actual,
      planned: percent(c[h.planned] ?? ''),
      estimate: percent(c[h.estimate] ?? ''),
      estimateColumn: header.cells[h.estimate],
      cells: Object.fromEntries(
        Object.entries(h)
          .filter(([, col]) => col)
          .map(([key, col]) => [key, ref(col)]),
      ),
    });
  }
  // Do not join histories by row position or name alone. Prefer the detailed
  // schedule over a duplicate submission view of the same task and dates.
  const all = plans;
  return all
    .filter(
      (p) =>
        p.cells.progress ||
        p.cells.estimate ||
        !all.some(
          (q) =>
            q.id === p.id &&
            (q.name === p.name ||
              (p.id &&
                p.sheet !== q.sheet &&
                q.start === p.start &&
                /제출용/.test(p.sheet) &&
                !/제출용/.test(q.sheet))) &&
            q.due === p.due &&
            (q.cells.progress || q.cells.estimate),
        ),
    )
    .map((p) => {
      const parent = p.parentId
        ? all.find(
            (other) =>
              other.sheet === p.sheet && other.id === p.parentId && other !== p,
          )
        : undefined;
      const isParent =
        !!p.id &&
        all.some(
          (other) =>
            other.sheet === p.sheet && other.parentId === p.id && other !== p,
        );
      const previous = p.id
        ? history.get(p.id + '|' + normalize(p.name))
        : undefined;
      const missing = [
        !p.owner && 'owner',
        !p.due && 'due',
        p.actual === null && 'current_progress',
      ].filter(Boolean);
      const status = !p.due
        ? 'unknown_due'
        : p.done && p.done <= asOf
          ? p.done > p.due
            ? 'completed_late'
            : 'completed'
          : p.actual === 100
            ? 'reported_complete'
            : p.due >= asOf
              ? 'not_past_due'
              : p.actual === null
                ? 'past_due_needs_confirmation'
                : 'past_due_incomplete';
      return {
        ...p,
        isParent,
        ...(parent
          ? { parent: { id: parent.id, name: parent.name, row: parent.row } }
          : {}),
        previous,
        missing,
        status,
      };
    });
}

type Source = {
  source: string;
  status: string;
  limited: boolean;
  items: {
    id: string;
    citation: string;
    text: string;
    signals?: ReturnType<typeof issueSignals>;
  }[];
};
type Task = ReturnType<typeof wbsTasks>[number];
// Only explicit task identifiers or the full title establish a direct link.
// Topic overlap is a lead for review, never a claim of completion or omission.
export function reconcileWbs(
  tasks: Array<{ task: Task; citation: string }>,
  sources: Source[],
  terms: string[],
  weekly = false,
) {
  const external = sources.filter(
    (s) =>
      s.source === 'gitlab' ||
      s.source === 'mail' ||
      (weekly && ['team', 'svn'].includes(s.source)),
  );
  const requests = external.flatMap((s) =>
    s.items.map((item) => ({
      source: s.source,
      item,
      body: normalize(
        item.text + ' ' + (s.source === 'mail' ? item.citation : ''),
      ),
    })),
  );
  const matched = new Set<string>();
  const planIds = new Set(
    tasks.map((p) => p.task.id?.toLowerCase()).filter(Boolean),
  );
  const rows = tasks.map(({ task, citation }) => {
    const title = normalize(task.name);
    const links = requests.flatMap(({ source, item, body }) => {
      const exact = title.length >= 4 && body.includes(title);
      const code =
        task.id &&
        /^[a-zA-Z0-9._-]{1,40}$/.test(task.id) &&
        new RegExp(
          '(?:^|[^a-z0-9])wbs[\\s:#-]*' +
            task.id.replaceAll('.', '\\.') +
            '(?![.a-z0-9_-])',
          'i',
        ).test(item.text);
      const overlap = terms.filter(
        (t) =>
          normalize(t).length >= 2 &&
          normalize(task.name).includes(normalize(t)) &&
          body.includes(normalize(t)),
      );
      // An explicit, different work item takes precedence over a reused title.
      if (
        weekly &&
        task.id &&
        !code &&
        /\bwbs[\s:#-]+[a-z]*\d/i.test(item.text)
      ) {
        const child =
          source === 'gitlab' &&
          [...item.text.matchAll(/\bwbs[\s:#-]+(\d+(?:\.\d+)+)/gi)].find(
            (m) =>
              !planIds.has(m[1]) &&
              m[1].slice(0, m[1].lastIndexOf('.')) === task.id,
          );
        if (child)
          return [
            {
              source,
              reference: item.citation,
              match: 'scope',
              overlap: ['WBS ' + child[1] + ' → ' + task.id],
            },
          ];
        return [];
      }
      if (weekly && source === 'gitlab' && task.isParent && (code || exact))
        return [
          {
            source,
            reference: item.citation,
            match: 'scope',
            overlap: [task.name],
          },
        ];
      if (
        weekly &&
        source === 'gitlab' &&
        !code &&
        item.signals &&
        task.signals
      ) {
        const hint = suggest(task.signals, item.signals);
        if (hint?.match === 'conflict') return [];
        if (hint && (!exact || hint.match === 'identifier'))
          return [{ source, reference: item.citation, ...hint }];
      }
      if (!code && !exact && !overlap.length) return [];
      if (code || exact) matched.add(item.id);
      return [
        {
          source,
          reference: item.citation,
          match: code ? 'wbs_id' : exact ? 'title' : 'topic_only',
          overlap,
        },
      ];
    });
    return { citation, status: task.status, missing: task.missing, links };
  });
  return {
    rows,
    unconfirmed: requests
      .filter((r) => !matched.has(r.item.id))
      .map((r) => r.item.citation),
    partial: sources.some((s) => s.limited || s.status !== 'ok'),
    rule: 'Compare only returned rows. Cite named cells and external references. Topic-only or unmatched requests require review, not proven omissions. Estimates and prior values are not current progress. Never infer completion from a closed issue.',
  };
}
