import type { CiEvidence, GitLabGet } from './gitlab-ci-evidence.js';

type Change = { new_path: string; diff: string };
type Proof = { url: string; basis: string };
type Criterion = { title: string; status: string; note: string };
const norm = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
const id = (s: string) =>
  s.match(/^\s*\[?((?:AC|REQ|SFR)[-_]\d+(?:-\d+)*)\b/i)?.[1].toUpperCase();
const clip = (s: string, n = 195) => (s.length <= n ? s : s.slice(0, n) + '…');

export function criteria(text: string) {
  const output: Criterion[] = [];
  let active = false,
    code = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      code = !code;
      continue;
    }
    if (code) continue;
    if (/^#{1,6}\s/.test(line)) {
      active =
        /^#{1,6}\s+(?:\d+[.)]\s*)?(?:acceptance criteria|인수\s*(?:기준|조건)|수용\s*(?:기준|조건)|완료\s*기준)\s*[:：]?$/i.test(
          line,
        );
      continue;
    }
    if (!active) continue;
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)/);
    if (bullet) output.push({ title: bullet[1], status: '', note: '' });
    else if (line.startsWith('|')) {
      const [title, status, ...rest] = line
        .slice(1)
        .replace(/\|$/, '')
        .split('|')
        .map((x) => x.trim());
      if (
        !title ||
        !status ||
        /^[:-]+$/.test(title) ||
        /^(?:수용\s*기준|인수\s*(?:조건|기준)|조건|criteria|criterion|acceptance criteria)$/i.test(
          title,
        )
      )
        continue;
      output.push({ title, status, note: rest.join(' | ') });
    }
  }
  return output;
}

function matchingRow(title: string, table: Criterion[]) {
  const key = norm(title),
    tag = id(title);
  if (!key) return;
  const matches = table.filter((r) => {
    if (tag || id(r.title)) return !!tag && tag === id(r.title);
    const other = norm(r.title);
    if (key === other) return true;
    // Allow a single omitted presentation qualifier, but keep negation, IDs,
    // numbers and environmental constraints (e.g. login state) significant.
    const [long, short] =
      key.length > other.length ? [key, other] : [other, key];
    if (short.length < 12 || short.length / long.length < 0.65) return false;
    let i = 0;
    while (i < short.length && long[i] === short[i]) i++;
    const gap = long.slice(i, i + long.length - short.length);
    return (
      /^(?:개발화면에|화면에|서브페이지안내를|해당화면에|페이지에서)$/.test(
        gap,
      ) && long.slice(i + gap.length) === short.slice(i)
    );
  });
  if (matches.length === 1) return matches[0];
}

// A line match is a lead for review, not an automatic acceptance decision.
const signals: [RegExp, RegExp, string][] = [
  [
    /동작\s*줄이기|reduced.motion/i,
    /prefers-reduced-motion/i,
    'reduced motion',
  ],
  [
    /다시 나오지|새로고침|재노출|persist/i,
    /localStorage|sessionStorage|closed|\.close\(\)/i,
    'dismissal persistence',
  ],
  [
    /대시보드형.*에서만|dashboard.only/i,
    /templateId.*dashboard/i,
    'template gate',
  ],
  [/본문 위치|layout shift/i, /position:\s*(absolute|fixed)/i, 'positioning'],
  [
    /가로 넘침|모바일|overflow/i,
    /@media.*max-width|overflow-x/i,
    'responsive layout',
  ],
  [
    /빈 화면|움직이|애니메이션|animation/i,
    /-move\.svg|animation:|@keyframes/i,
    'motion asset',
  ],
  [/404/, /404|notFoundPage/i, '404 handling'],
  [/안내 문구|설명 문구/, /characterGuide.*text=|cg-say/i, 'guide text'],
];
function lineSignal(title: string, line: string) {
  if (
    /메인|홈|home/i.test(title) &&
    /말풍선|안내|guide/i.test(title) &&
    /나오지 않|제거|삭제|remove/i.test(title) &&
    /[-_](?:\(\?:)?(?:helper|guide)\b(?!\.[jt]s)/i.test(line)
  )
    return 'main guide removal';
  const tag = id(title);
  if (
    tag &&
    new RegExp('(?:^|[^A-Z0-9_-])' + tag + '(?![A-Z0-9_-])', 'i').test(line)
  )
    return tag;
  if (title.length >= 8 && line.includes(title)) return 'criterion text';
  const literal = title.match(/`([\w.-]{4,80})`/)?.[1];
  if (literal && line.includes(literal)) return literal;
  return signals.find(([q, s]) => q.test(title) && s.test(line))?.[2];
}

// Setup code may mention the same asset or storage key. Only cite an
// assertion, and prefer a check of persisted visibility over a click.
function assertionSignal(title: string, line: string) {
  if (/^\s*(?:\/\/|\/\*|\*|#)/.test(line) ||
      !/\b(?:assert\w*|expect|verify|should)\b/i.test(line)) return;
  if (/다시 나오지|새로고침|재노출|persist/i.test(title)) {
    return /(?:localStorage|sessionStorage|(?:open|reload)\(.*hidden)/i.test(line)
      ? 'dismissal persistence' : undefined;
  }
  const signal = lineSignal(title, line);
  if (signal === 'main guide removal' &&
      !/doesNotMatch|not[._]|absent|notContain|toBeHidden/i.test(line)) return;
  return signal;
}

export async function criterionFiles(
  get: GitLabGet,
  base: string,
  head: string,
  changes: Change[],
  titles: string[],
  isTest: (path: string) => boolean,
) {
  const proof = titles.map(() => ({
    source: [] as Proof[],
    automation: [] as Proof[],
  }));
  const seen = new Set<string>();
  const candidates = changes.filter((c) =>
    /\.(?:[cm]?[jt]sx?|jspf?|tag|java|css|vue|py|go|kt|html|scss|cs|php|rb|rs|svg)$/i.test(
      c.new_path,
    ),
  );
  const ranked = candidates
    .map((c) => {
      const edits = c.diff.split('\n').filter((l) => /^[+-](?![+-])/.test(l));
      const hits = titles.map((title) =>
        edits.find((l) => lineSignal(title, l)),
      );
      return { c, hits, score: hits.filter(Boolean).length };
    })
    .filter((x) => x.score || isTest(x.c.new_path))
    .sort(
      (a, b) =>
        Number(isTest(b.c.new_path)) - Number(isTest(a.c.new_path)) ||
        b.score - a.score,
    );
  let reads = 0;
  for (const { c, hits } of ranked) {
    const test = isTest(c.new_path);
    if (reads >= 8) break;
    if (
      !test &&
      !hits.some(
        (h, i) =>
          h &&
          proof[i].source.length < 2 &&
          !seen.has(c.new_path.endsWith('.svg') ? 'svg' : c.new_path),
      )
    )
      continue;
    reads++;
    const response = await get(
      'repository/files/' + encodeURIComponent(c.new_path),
      { ref: head },
    ).catch(() => null);
    const file = response?.body as Record<string, unknown> | undefined;
    if (
      file?.file_path !== c.new_path ||
      file.encoding !== 'base64' ||
      typeof file.content !== 'string'
    )
      continue;
    const lines = Buffer.from(file.content, 'base64')
      .toString('utf8')
      .split('\n');
    const added = new Set(
      c.diff
        .split('\n')
        .filter((l) => /^\+[^+]/.test(l))
        .map((l) => l.slice(1).trim()),
    );
    const url =
      base +
      '/-/blob/' +
      head +
      '/' +
      c.new_path.split('/').map(encodeURIComponent).join('/');
    for (const [i, title] of titles.entries()) {
      const bucket = test ? proof[i].automation : proof[i].source;
      if (bucket.length >= 2) continue;
      const removed = hits[i];
      if (
        !test &&
        removed?.startsWith('-') &&
        lineSignal(title, removed) === 'main guide removal' &&
        !lines.some((l) => lineSignal(title, l) === 'main guide removal')
      ) {
        bucket.push({
          url,
          basis: 'guide selector removed in diff and absent in target file',
        });
        continue;
      }
      const signal = test ? assertionSignal : lineSignal;
      const index = lines.findIndex((l) => {
        if (!test && !added.has(l.trim())) return false;
        const basis = signal(title, l);
        return !!basis && (test || basis !== 'main guide removal');
      });
      if (index >= 0)
        bucket.push({
          url: url + '#L' + (index + 1),
          basis: signal(title, lines[index])!,
        });
    }
    seen.add(c.new_path.endsWith('.svg') ? 'svg' : c.new_path);
  }
  return proof;
}

async function cases(get: GitLabGet, ci: CiEvidence) {
  if (ci.state !== 'reported' || !ci.id) return { items: [], limited: true };
  const items: { name: string; status: string }[] = [];
  for (let page = 1; page <= 3; page++) {
    const result = await get('pipelines/' + ci.id + '/test_report', {
      page,
      per_page: 10,
    }).catch(() => null);
    const body = result?.body as
      | { test_suites?: { test_cases?: { name: string; status: string }[] }[] }
      | undefined;
    if (!Array.isArray(body?.test_suites)) return { items, limited: true };
    for (const suite of body.test_suites) {
      if (!Array.isArray(suite?.test_cases)) return { items, limited: true };
      for (const t of suite.test_cases)
        if (typeof t?.name === 'string' && typeof t.status === 'string')
          items.push({ name: t.name, status: t.status });
    }
    if (!result?.next) break;
  }
  return { items, limited: items.length !== ci.tests?.count };
}

export async function acceptance(
  get: GitLabGet,
  issueText: string,
  mrText: string,
  ci: CiEvidence,
  proof: Awaited<ReturnType<typeof criterionFiles>> = [],
) {
  const issue = criteria(issueText),
    table = criteria(mrText);
  const list = issue.length ? issue : table;
  const run = list.length ? await cases(get, ci) : { items: [], limited: true };
  return {
    basis: issue.length ? 'issue' : table.length ? 'mr_only' : 'no_criteria',
    total: list.length,
    truncated: list.length > 16,
    caseCoverageLimited: run.limited,
    criteria: list.slice(0, 16).map(({ title }, index) => {
      const row = matchingRow(title, table);
      const duplicate =
        !!row &&
        list.some((c, i) => i !== index && matchingRow(c.title, [row]) === row);
      const note = duplicate ? '' : (row?.note ?? '');
      const tag = id(title);
      const matches = duplicate
        ? []
        : run.items.filter((t) =>
            tag
              ? new RegExp(
                  '(?:^|[^A-Z0-9_-])' + tag + '(?![A-Z0-9_-])',
                  'i',
                ).test(t.name)
              : norm(title).length >= 8 && norm(t.name) === norm(title),
          );
      const ciResult = matches.some((t) =>
        ['failed', 'error'].includes(t.status),
      )
        ? 'failed'
        : !matches.length
          ? 'unconfirmed'
          : matches.some((t) => t.status !== 'success')
            ? 'incomplete'
            : run.limited
              ? 'partial'
              : 'passed';
      const status = clip(duplicate ? '' : (row?.status ?? ''), 40);
      const manual = /수동.*실패|manual.*fail/i.test(note)
        ? 'failed'
        : /미확인|미검증|보지 않|확인 필요|경로만 확인|가림\(|not tested|pending/i.test(
              note,
            )
          ? 'pending'
          : /화면으로 확인|수동.*확인|브라우저.*확인|Chrome|새로고침해|manual.*pass/i.test(
                note,
              )
            ? 'reported'
            : 'unconfirmed';
      const decision =
        ciResult === 'failed' ||
        manual === 'failed' ||
        /^(미충족|실패|미구현|failed|not implemented)$/i.test(status)
          ? 'failed_or_gap'
          : manual === 'pending' ||
              ciResult === 'incomplete' ||
              /^(일부|부분|partial)$/i.test(status)
            ? 'partial'
            : /^(충족|통과|passed|met)$/i.test(status) && !!note
              ? 'reported_met'
              : 'unconfirmed';
      return {
        title: clip(title),
        decision,
        mrStatus: status || undefined,
        note: clip(note) || undefined,
        source: proof[index]?.source ?? [],
        automation: {
          ciResult,
          matched: matches.length,
          cases: matches
            .slice(0, 2)
            .map((t) => ({ name: clip(t.name, 100), status: t.status })),
          scripts: proof[index]?.automation ?? [],
        },
        manual,
        needsReview:
          decision !== 'reported_met' ||
          ciResult !== 'passed' ||
          manual !== 'reported',
      };
    }),
  };
}
