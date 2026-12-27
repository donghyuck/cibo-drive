import { acceptance, criteria, criterionFiles } from './acceptance-evidence.js';
import { HttpError } from './drive-db.js';
import { mergeRequestCi, pipelineById } from './gitlab-ci-evidence.js';
import { inspectIssue, validationNotes } from './implementation-review.js';
import { sentReplies } from './weekly-mail.js';
import { weeklyDelivery, weeklyReport, within } from './weekly-review.js';
import { wbsTasks } from './wbs.js';
import { rankedMail } from './mail-subject.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { labelInput, labelEvidence } from './label-evidence.js';
import { mcpTrace, traceToolCall } from './mcp-timing.js';

const schema = z.object(labelInput);
const request = schema.parse({
  label: 'GOE',
  googleSvnFocus: ['WBS'],
  gitlab: { terms: ['대시보드'] },
  myboxFilename: '일정',
  mail: { provider: 'bizbee', terms: ['SSO'] },
});
const binding = {
  bindingId: 'binding',
  folder: '착수계',
  directory: 'project',
  path: 'team/project',
  origin: 'https://git.example',
};
const ctx = {
  label: { id: 'one', name: '교육청', aliases: ['GOE'] },
  team: [],
  googleSvn: [binding],
  gitlab: [binding],
};
const account = { id: 'mailbox', provider: 'bizbee' };
function fixture() {
  const starts = new Set<string>();
  const start = async (name: string) => {
    starts.add(name);
    await new Promise((r) => setImmediate(r));
  };
  const adapters = {
    settings: {},
    actor: { space_id: 1, id: 'user' },
    tokenHash: 'token',
    review: {
      grant: async () => true,
      inspect: async () => {
        await start('svn');
        return {
          nextOffset: null,
          items: [{ path: 'WBS_v0.7.xlsx', status: 'send', relevant: true }],
        };
      },
    },
    git: {
      context: async () => ctx,
      read: async () => {
        await start('git');
        return {
          items: [
            {
              id: 'abc12345',
              title: '대시보드',
              text: '계획 제출 후 추천 교육',
            },
            { id: 'other', title: 'n/a' },
          ],
        };
      },
    },
    box: {
      list: async () => [
        {
          drive: 'd',
          root: 'r',
          name: 'project',
          readOriginal: true,
          labels: [{ name: '교육청' }],
        },
      ],
      browse: async () => {
        await start('box');
        return { entries: [{ id: '1', name: '일정.txt', size: 10 }] };
      },
      read: async () => ({ content: '시험 일정' }),
    },
    mail: {
      list: async () => [account],
      search: async () => {
        await start('mail');
        return {
          uidValidity: '0',
          messages: [{ uid: 11, subject: 'SSO', messageRef: 'ref' }],
        };
      },
      read: async (_owner: string, params: Record<string, unknown>) => {
        assert.equal(params.messageRef, 'ref');
        return { subject: 'SSO', text: '대표자명 수정' };
      },
    },
  };
  const run = (q = request) =>
    labelEvidence(
      q,
      adapters as unknown as Parameters<typeof labelEvidence>[1],
    );
  return { adapters, run, starts };
}

test('one read fans out; trace has only source metadata and hashes', async () => {
  const { run, starts } = fixture();
  const trace = { start: 0, stages: {} };
  const pending = mcpTrace.run(trace, () => run());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(starts, new Set(['git', 'box', 'svn', 'mail']));
  const result = await pending;
  assert.deepEqual(
    result.sources.map((s) => s.status),
    Array(4).fill('ok'),
  );
  const [svn, box, git, mail] = result.sources;
  assert.equal(svn.items[0].metadataOnly, true);
  assert.equal(box.items[0].text, '시험 일정');
  assert.equal(git.items.length, 1);
  assert.match(git.items[0].citation, /commit\/abc12345$/);
  assert.equal(mail.scope, 'keyword_only');
  assert.equal(mail.items[0].text, '대표자명 수정');
  assert.match(JSON.stringify(trace), /textHash/);
  assert.doesNotMatch(
    JSON.stringify(trace),
    /SSO|수정|일정|mailbox|abc12345|WBS|token/,
  );
});
test('no provider is queried for an unresolved label or unrequested source', async () => {
  const { adapters, starts, run } = fixture();
  assert.deepEqual((await run(schema.parse({ label: 'GOE' }))).sources, []);
  adapters.git.context = async () =>
    ({ matches: ['A', 'B'] }) as unknown as typeof ctx;
  assert.equal((await run()).status, 'label_unresolved');
  assert.equal(starts.size, 0);
});
test('ambiguous account, failure and metadata only access stay separate', async () => {
  const { adapters, run, starts } = fixture();
  adapters.mail.list = async () => [account, account];
  adapters.git.read = async () => {
    throw Error('secret');
  };
  const list = adapters.box.list;
  adapters.box.list = async () =>
    (await list()).map((x) => ({ ...x, readOriginal: false }));
  const result = await run();
  assert.equal(starts.has('mail'), false);
  assert.equal(result.sources[1].items[0].metadataOnly, true);
  assert.equal(result.sources[2].status, 'unavailable');
  assert.equal(result.sources[3].status, 'select_account');
  assert.doesNotMatch(JSON.stringify(result), /secret|시험 일정/);
});
test('revoking bindings during the request prevents release', async () => {
  for (const provider of ['git', 'mail', 'box', 'svn']) {
    const { adapters, run } = fixture();
    const result = run();
    await Promise.resolve();
    await Promise.resolve();
    if (provider === 'git')
      adapters.git.context = async () => ({ ...ctx, gitlab: [] });
    if (provider === 'mail') adapters.mail.list = async () => [];
    if (provider === 'box') adapters.box.list = async () => [];
    if (provider === 'svn') adapters.review.grant = async () => false;
    await assert.rejects(result, /scope changed/);
  }
});

test('count individual MCP follow-ups without logging client input', () => {
  const trace: { start: number; stages: {}; tool?: string } = {
    start: 0,
    stages: {},
  };
  mcpTrace.run(trace, () => {
    traceToolCall({ method: 'tools/list' });
    assert.equal(trace.tool, undefined);
    for (const name of [
      'read_mail',
      'read_gitlab_project',
      'review_google_svn_changes',
      'read_mybox_file',
    ]) {
      traceToolCall({ method: 'tools/call', params: { name } });
      assert.equal(trace.tool, name);
    }
    traceToolCall({ method: 'tools/call', params: { name: 'secret example' } });
    assert.equal(trace.tool, 'other_tool');
  });
});

test('missing links give scoped guidance without widening the team search', async () => {
  const { run, starts } = fixture();
  const result = await run(
    schema.parse({
      label: 'GOE',
      teamQuestion: 'SSO',
      gitlab: { terms: ['home'], project: 'unknown' },
    }),
  );
  assert.deepEqual(result.notices, [
    {
      source: 'team',
      reason: 'no_accessible_label_link',
      nextAction: 'suggest_label_management_or_request_outside_search',
    },
  ]);
  assert.deepEqual(
    result.sources.map((s) => s.status),
    ['not_linked', 'no_match'],
  );
  assert.equal(starts.size, 0);
});

test('WBS, issues and mail share one request; a changed file invalidates the reply', async () => {
  const { adapters, run } = fixture();
  const issueQueries: string[] = [];
  let valid = true;
  Object.assign(adapters.review, {
    workbook: async () => ({
      id: 'workbook',
      path: 'plan.xlsx',
      version: '7',
      valid: async () => valid,
      rows: [
        {
          row: 1,
          sheet: 'Tasks',
          cells: {
            A: 'WBS',
            B: '작업명',
            C: '계획 완료',
            D: '담당자',
            E: '진척률',
          },
        },
        {
          row: 2,
          sheet: 'Tasks',
          cells: {
            A: '2.3',
            B: 'SSO 연동 시험',
            C: '2026-12-12',
            D: '개발',
            E: '70%',
          },
        },
      ],
    }),
  });
  Object.assign(adapters.git, {
    read: async (_: unknown, args: { kind: string; query: string }) => {
      assert.equal(args.kind, 'issues');
      issueQueries.push(args.query);
      return {
        items: [
          {
            iid: 3,
            title: 'SSO 연동 시험',
            text: 'WBS 2.3 테스트',
            state: 'opened',
          },
        ],
      };
    },
  });
  const q = schema.parse({
    label: 'GOE',
    wbs: { terms: ['SSO', '로그인'], asOf: '2026-12-26' },
    gitlab: { kind: 'issues', terms: ['SSO', '로그인'] },
    mail: request.mail,
  });
  const result = await run(q);
  assert.deepEqual(
    result.sources.map((s) => s.source),
    ['wbs', 'gitlab', 'mail'],
  );
  assert.deepEqual(issueQueries, ['SSO', '로그인']);
  assert.equal(result.sources[1].items.length, 1);
  assert.ok(result.comparison);
  assert.equal(result.comparison.rows[0].status, 'past_due_incomplete');
  assert.deepEqual(
    result.comparison.rows[0].links.map((l) => l.match),
    ['wbs_id', 'topic_only'],
  );
  assert.equal(result.comparison.unconfirmed.length, 1);
  assert.match(result.sources[0].items[0].text, /Tasks!E2/);
  valid = false;
  await assert.rejects(run(q), /scope changed/);
});

test('three linked projects share the two GitLab request slots and preserve partial hits', async () => {
  const { run, adapters } = fixture();
  adapters.git.context = async () => ({
    ...ctx,
    gitlab: ['a', 'b', 'c'].map((bindingId) => ({ ...binding, bindingId })),
  });
  let peak = 0,
    active = 0,
    calls = 0;
  Object.assign(adapters.git, {
    read: async (_: unknown, args: { query: string }) => {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (args.query === 'SSO') throw new Error('unavailable');
      return { items: [{ iid: 1, title: '로그인' }] };
    },
  });
  const result = await run(
    schema.parse({
      label: 'GOE',
      wbs: { terms: ['SSO', '로그인'], asOf: '2026-12-26' },
      gitlab: { kind: 'issues', terms: ['SSO', '로그인'] },
    }),
  );
  assert.equal(calls, 6);
  assert.equal(peak, 2);
  const projects = result.sources.filter((x) => x.source === 'gitlab');
  assert.equal(projects.length, 3);
  assert.ok(projects.every((p) => p.limited && p.items.length === 1));
});

test('a WBS-only request never queries GitLab or mail, including after revocation', async () => {
  const { run, adapters, starts } = fixture();
  Object.assign(adapters.review, { workbook: async () => null });
  const r = await run(
    schema.parse({ label: 'GOE', wbs: { terms: ['SSO'], asOf: '2026-12-26' } }),
  );
  assert.deepEqual(
    r.sources.map((s) => [s.source, s.status]),
    [['wbs', 'not_linked']],
  );
  assert.equal(starts.size, 0);
});

test('both issue topics survive a crowded first project page', async () => {
  const { run, adapters } = fixture();
  Object.assign(adapters.review, { workbook: async () => null });
  Object.assign(adapters.git, {
    read: async (_: unknown, a: { query: string }) => ({
      items: (a.query === 'SSO' ? [9] : [1, 2, 3, 4]).map((iid) => ({
        iid,
        title: a.query,
      })),
    }),
  });
  const result = await run(
    schema.parse({
      label: 'GOE',
      wbs: { terms: ['로그인'], asOf: '2026-12-26' },
      gitlab: { kind: 'issues', terms: ['로그인', 'SSO'] },
    }),
  );
  assert.equal(result.sources[1].items.length, 3);
  assert.ok(
    result.sources[1].items.some((i) => i.citation.endsWith('/issues/9')),
  );
});

test('compound mail clues reuse the current authorized inbox page with exact UID and explicit since', async () => {
  const { adapters, run } = fixture();
  const searchCalls: unknown[] = [];
  const reads: number[] = [];
  const subject = 'FW: Re: 교육청 SSO 연계 협약서 초안 공유의 건';
  Object.assign(adapters.mail, {
    search: async (_: string, args: unknown) => {
      searchCalls.push(args);
      return {
        uidValidity: '0',
        totalMatches: 3,
        messages: [
          { uid: 12, subject: '교육청 협약 추진 회신' },
          { uid: 11, subject, messageRef: 'original' },
          { uid: 10, subject: 'SSO 교육 일정' },
        ],
      };
    },
    read: async (_: string, args: { uid: number; messageRef: string }) => {
      reads.push(args.uid);
      assert.equal(args.messageRef, 'original');
      return { subject, text: '대표자명 수정' };
    },
  });
  const result = await run(
    schema.parse({
      label: 'GOE',
      mail: {
        provider: 'bizbee',
        terms: ['SSO 협약 회신'],
        since: '2026-12-01',
      },
    }),
  );
  assert.deepEqual(searchCalls, [
    {
      connectionId: 'mailbox',
      folder: 'INBOX',
      query: '교육청',
      since: '2026-12-01',
      limit: 30,
    },
  ]);
  assert.deepEqual(reads, [11]);
  assert.equal(result.sources[0].items[0].text, '대표자명 수정');
  assert.ok(result.sources[0].items[0].citation.includes(subject));
});

test('mail ranking keeps anchors, rejects generic replies and prefers exact phrases', () => {
  const near = { subject: 'SSO 연계 협약서 수정' },
    exact = { subject: 'SSO 협약' },
    wrong = { subject: 'lesson 협약 회신' };
  assert.deepEqual(rankedMail([wrong, near, exact], ['SSO 협약']), [
    exact,
    near,
  ]);
  assert.deepEqual(rankedMail([near, wrong], ['SSO·협약 회신']), [near]);
  assert.deepEqual(rankedMail([wrong, near], ['회신', '메일']), []);
  assert.deepEqual(rankedMail([near], ['협약서 수정'.normalize('NFD')]), [
    near,
  ]);
});

const week = { start: '2026-12-21', end: '2026-12-27' };
const weeklyRows = [
  {
    A: 'WBS',
    B: '업무명',
    C: '계획 완료',
    D: '진척률',
    E: '담당자',
    F: '실제 완료',
  },
  { A: '1.2', B: '로그인 검증', C: '2026-12-22', D: '60%', E: 'QA', F: '' },
  { A: '1.3', B: '보고서 제출', C: '2026-12-23', D: '', E: 'PM', F: '' },
  {
    A: '1.4',
    B: '화면 설계',
    C: '2026-12-21',
    D: '100%',
    E: 'UX',
    F: '2026-12-21',
  },
].map((cells, i) => ({ cells, row: i + 1, sheet: '일정', epoch: false }));

test('weekly review scopes SVN, issues and mail to a WBS without implying completion', async () => {
  const { adapters, run } = fixture();
  let valid = true;
  Object.assign(adapters.review, {
    workbook: async () => ({
      id: 'w',
      version: '5',
      path: 'WBS.xlsx',
      valid: async () => true,
      rows: weeklyRows,
    }),
    history: async () => ({
      path: 'https://svn.example/trunk/',
      valid: async () => valid,
      entries: [
        {
          revision: '51',
          author: 'qa',
          date: '2026-12-20T15:00:00Z',
          message: 'WBS 1.2 테스트 추가',
        },
        {
          revision: '52',
          author: 'qa',
          date: '2026-12-27T15:00:00Z',
          message: 'next-week-secret',
        },
      ],
    }),
  });
  adapters.git.read = async () =>
    ({
      items: [
        {
          iid: 5,
          title: '로그인 검증',
          updated_at: '2026-12-23',
          state: 'closed',
        },
        {
          iid: 7,
          title: '추가 연계 요청',
          created_at: '2026-12-24',
          state: 'opened',
        },
      ],
    }) as any;
  const date = '2026-12-23T00:00:00Z';
  Object.assign(adapters.mail, {
    list: async () => [{ ...account, address: 'me@example.test' }],
    search: async () => ({
      uidValidity: '42',
      totalMatches: 2,
      messages: [
        { uid: 8, subject: '[GOE] 로그인 검증 요청', date },
        { uid: 9, subject: '[GOE2] unrelated-secret', date },
      ],
    }),
    read: async () => ({
      date,
      from: ['qa@example.test'],
      subject: '[GOE] 로그인 검증 요청',
      text: '결과 부탁합니다.',
      messageId: '<id@example.test>',
    }),
    replies: async () => [{ status: 'no_direct_reply_found' }],
  });
  const q = schema.parse({ label: 'GOE', weekly: week });
  const result = await run(q);
  assert.ok(result.weekly);
  assert.deepEqual(
    result.sources.map((s) => s.source),
    ['team', 'wbs', 'mail', 'svn', 'gitlab'],
  );
  const wire = weeklyDelivery(result.weekly, result.sources);
  const body = JSON.stringify(wire);
  assert.match(body, /UID 8/);
  assert.match(body, /r51/);
  assert.equal(wire.weekly.coverage.analyzedRows, 3);
  assert.ok(wire.weekly.tasks.some((t) => t.cells.actual === 'D2'));
  assert.equal(body.split('https://drive.google.com/open?id=w').length, 2);
  assert.ok(body.length < JSON.stringify(result).length);
  assert.equal(result.weekly.delayed.length, 1);
  assert.equal(result.weekly.needsProgressCheck.length, 1);
  const login = result.weekly.tasks.find((t) => t.id === '1.2')!;
  assert.equal(login.actual, 60);
  assert.equal(login.cells.progress, '일정!D2');
  assert.deepEqual(
    login.links.map((l) => l.source),
    ['mail', 'svn', 'gitlab'],
  );
  assert.match(login.links[1].reference, /r51/);
  assert.equal(
    result.weekly.tasks.find((t) => t.id === '1.4')!.completedThisWeek,
    true,
  );
  assert.deepEqual(result.weekly.possibleOmissions, [
    'https://git.example/team/project/-/issues/7',
  ]);
  assert.equal(result.weekly.replies[0].status, 'no_direct_reply_found');
  assert.doesNotMatch(
    JSON.stringify(result),
    /unrelated-secret|next-week-secret/,
  );
  assert.equal(result.weekly.partial, true);
  assert.equal(result.weekly.completedThisWeek.length, 1);
  assert.equal(result.weekly.dueThisWeek.length, 3);
  assert.ok(
    result.weekly.missingFields.some((t) =>
      t.fields.includes('current_progress'),
    ),
  );
  adapters.mail.read = async () => {
    throw new Error('lost permission');
  };
  const restricted = await run(q);
  assert.equal(
    restricted.sources.find((s) => s.source === 'mail')?.status,
    'unavailable',
  );
  assert.deepEqual(restricted.weekly?.replies, []);
  assert.ok(restricted.weekly?.tasks.length);

  valid = false;
  await assert.rejects(run(q), /scope changed/);
  assert.throws(() =>
    schema.parse({ label: 'GOE', weekly: { ...week, end: '2026-12-28' } }),
  );
  await assert.rejects(run({ ...q, includeOutsideTeam: true }), /weekly alone/);
});

test('same task links to team text, not outside-label documents or similar WBS codes', () => {
  const task = wbsTasks(weeklyRows, ['1.2'], week.end)[0];
  const source = {
    source: 'team',
    status: 'ok',
    scope: 'label',
    limited: false,
    items: [
      { id: 'a', text: 'WBS 1.2 검토 중', citation: 'doc#1' },
      { id: 'b', text: 'WBS 1.20 로그인 검증', citation: 'doc#2' },
    ],
  };
  const result = weeklyReport(
    week,
    [{ task, citation: 'w' }],
    [source, { ...source, scope: 'outside_label' }],
  );
  assert.deepEqual(
    result.tasks[0].links.map((l) => l.reference),
    ['doc#1'],
  );
  const limited = weeklyReport(
    week,
    [{ task, citation: 'w' }],
    [
      { source: 'wbs', status: 'ok', scope: 'label', limited: true, items: [] },
      {
        source: 'gitlab',
        scope: 'label',
        status: 'ok',
        limited: false,
        items: [
          {
            id: '1',
            text: 'unrelated request',
            citation: 'issue-1',
            issue: { overdue: true },
          },
        ],
      },
    ],
  );
  assert.deepEqual(limited.possibleOmissions, []);
  assert.deepEqual(limited.unmappedWithoutFullWbs, ['issue-1']);
  assert.deepEqual(limited.overdueIssues, ['issue-1']);
  assert.equal(within(week, '2026-12-27T14:59:59Z'), true);
  assert.equal(within(week, '2026-12-27T15:00:00Z'), false);
});

test('sent mail requires a direct matching parent, recipient, account and date; incomplete evidence is unknown', async () => {
  const msg = {
    date: '2026-12-22T10:00:00Z',
    messageId: '<req@example.test>',
    recipients: ['a@example.test'],
  };
  const envelope = {
    inReplyTo: msg.messageId,
    date: '2026-12-23T10:00:00Z',
    from: [{ address: 'me@example.test' }],
    to: [{ address: 'a@example.test' }],
  };
  let released = 0;
  const client: any = {
    list: async () => [{ path: 'Sent Messages', flags: new Set(['\\Sent']) }],
    mailbox: { uidValidity: 43 },
    getMailboxLock: async () => ({ release: () => released++ }),
    search: async () => [19],
    fetchAll: async () => [{ uid: 19, envelope }],
  };
  const check = async () =>
    (await sentReplies(client, 'me@example.test', [msg], week.end))[0];
  assert.match((await check()).citation!, /Sent Messages.*UID 19/);
  for (const change of [
    { inReplyTo: '<other>' },
    { from: [] },
    { to: [] },
    { date: '2026-12-28T00:00:00Z' },
  ]) {
    client.fetchAll = async () => [
      { uid: 19, envelope: { ...envelope, ...change } },
    ];
    assert.equal((await check()).status, 'unconfirmed');
  }
  client.search = async () => [];
  assert.equal((await check()).status, 'no_direct_reply_found');
  assert.equal(released, 6);
  client.list = async () => [];
  assert.equal((await check()).status, 'unconfirmed');
});

test('weekly mail uses a single text search, verifies the current body and excludes keyword-only and quoted matches', async () => {
  const { adapters, run } = fixture();
  const date = '2026-12-23T00:00:00Z';
  const samples = [
    ['자동 알림', '사업명 - [교육청 지방공무원 역량진단 구축] 검토 완료'],
    ['[EDU] 확인', '일정 회신 부탁합니다.'],
    ['다른 사업', '타 기관 역량진단 요청 unrelated-secret'],
    ['이전 공지', '안녕하세요\n> 교육청 이전 요청 quoted-secret'],
    ['공지', '[Project Atlas] 결과 요청'],
  ];
  let searches = 0,
    replyChecks = 0;
  Object.assign(adapters.mail, {
    search: async (
      _o: string,
      _args: unknown,
      _mcp: boolean,
      opts: { queries: string[] },
    ) => {
      searches++;
      assert.deepEqual(
        new Set(opts.queries),
        new Set(['교육청', 'GOE', 'EDU', '역량진단', 'Project Atlas']),
      );
      return {
        uidValidity: '2',
        totalMatches: samples.length,
        messages: samples.map(([subject], uid) => ({ uid, subject, date })),
      };
    },
    read: async (_o: string, { uid }: { uid: number }) => ({
      subject: samples[uid][0],
      text: samples[uid][1],
      date,
      from: [],
    }),
    replies: async (
      _o: string,
      _id: string,
      _address: string,
      requests: unknown[],
    ) => {
      replyChecks = requests.length;
      return requests.map(() => ({ status: 'unconfirmed' }));
    },
  });
  const result = await run(
    schema.parse({
      label: 'GOE',
      weekly: {
        ...week,
        projectName: 'Project Atlas',
        abbreviations: ['EDU'],
        keywords: ['역량진단'],
      },
    }),
  );
  const mail = result.sources.find((s) => s.source === 'mail')!;
  assert.equal(searches, 1);
  assert.equal(mail.items.length, 3);
  assert.equal(replyChecks, 2);
  assert.equal(
    mail.items.find((m) => m.text.includes('자동 알림'))?.request,
    false,
  );
  assert.doesNotMatch(JSON.stringify(result), /unrelated-secret|quoted-secret/);
});

test('weekly WBS reconciles beyond the display budget and does not report a linked final row as omitted', async () => {
  const { adapters, run } = fixture();
  const rows = [
    weeklyRows[0],
    ...Array.from({ length: 70 }, (_, i) => ({
      sheet: '일정',
      epoch: false,
      row: i + 2,
      cells: {
        A: String(i + 1),
        B: '업무 ' + (i + 1),
        C: i === 69 ? '2026-12-22' : '2026-12-01',
        D: i === 69 ? '45%' : '',
        E: '담당자',
      },
    })),
  ];
  Object.assign(adapters.review, {
    workbook: async () => ({
      id: 'file',
      path: 'WBS.xlsx',
      version: '1',
      valid: async () => true,
      rows,
    }),
    history: async () => null,
  });
  adapters.git.read = async () =>
    ({
      items: [
        { iid: 1, title: 'WBS 70', updated_at: '2026-12-23', state: 'opened' },
      ],
    }) as any;
  const result = await run(schema.parse({ label: 'GOE', weekly: week }));
  const report = result.weekly!;
  assert.equal(report.coverage.analyzedRows, 70);
  assert.equal(report.coverage.detailRows, 24);
  assert.equal(report.coverage.needsProgressCheck, 69);
  assert.equal(report.coverage.delayed, 1);
  assert.equal(report.coverage.linkedRows, 1);
  assert.equal(
    report.tasks.find((t) => t.id === '70')?.cells.progress,
    '일정!D71',
  );
  assert.deepEqual(report.possibleOmissions, []);
  assert.match(result.nextAction!, /answer_now/);
});

test('WBS and issue mapping reads only the two requested sources', async () => {
  const { adapters, run, starts } = fixture();
  Object.assign(adapters.review, {
    workbook: async () => ({
      id: 'w',
      version: '5',
      path: 'WBS.xlsx',
      valid: async () => true,
      rows: weeklyRows,
    }),
    history: async () => {
      starts.add('history');
      throw Error('unexpected history');
    },
  });
  const result = await run(
    schema.parse({ label: 'GOE', weekly: { ...week, mode: 'wbs_gitlab' } }),
  );
  assert.deepEqual(
    result.sources.map((s) => s.source),
    ['wbs', 'gitlab'],
  );
  assert.deepEqual([...starts], ['git']);
  assert.equal(result.weekly?.coverage.analyzedRows, 3);
  assert.equal(result.notices?.length, 0);
});

test('implementation review distinguishes recorded acceptance gaps from unverified or unrelated merges', async () => {
  const notes = validationNotes(
    '| 버튼 | 미구현 | 대기 |\n| 로그인 | 일부 | 미확인 |\n- verify: OK\n- gradlew test 50건, 실패 0\n- [ ] manual check',
  );
  assert.deepEqual(notes.missing, ['버튼']);
  assert.equal(notes.partial.length, 1);
  assert.ok(notes.manualPending && notes.testsReported && notes.verifyReported);
  const unrelated = await inspectIssue(
    async (endpoint) => ({
      body: endpoint.endsWith('closed_by')
        ? [{ state: 'merged', iid: 9, project_id: 990 }]
        : [
            {
              state: 'merged',
              iid: 10,
              project_id: 1,
              description: 'Closes #1090',
            },
          ],
    }),
    '1',
    'https://test.invalid/p',
    109,
  );
  assert.equal(unrelated.implementation, 'unverified');
  const mr = {
    iid: 9,
    project_id: 1,
    state: 'merged',
    description: '| 화면 | 미구현 | 다음 일정 |',
  };
  const missing = await inspectIssue(
    async (path) => ({ body: path.endsWith('closed_by') ? [mr] : mr }),
    '1',
    'https://test.invalid/p',
    109,
  );
  assert.equal(missing.implementation, 'reported_gap');
  assert.equal(missing.requiresReview, true);
});

test('closed issues, changed-away code and unrelated CI do not establish current implementation', async () => {
  const mr = {
    project_id: 1,
    iid: 5,
    state: 'merged',
    sha: 'a'.repeat(40),
    target_branch: 'develop',
    head_pipeline: { id: 42, sha: 'b'.repeat(40), status: 'success' },
  };
  const audit = await inspectIssue(
    async (path) => {
      if (path.endsWith('closed_by')) return { body: [mr] };
      if (path.endsWith('/5')) return { body: mr };
      if (path.includes('branches/'))
        return { body: { commit: { id: 'c'.repeat(40) } } };
      if (path.endsWith('/diffs'))
        return {
          body: [
            { new_path: 'app.js', diff: '+function displayPanel() {' },
            { new_path: 'tests/guide.js', diff: '+function displayPanel() {' },
          ],
        };
      assert.equal(path, 'repository/files/app.js');
      return {
        body: {
          file_path: 'app.js',
          encoding: 'base64',
          content: Buffer.from('different').toString('base64'),
        },
      };
    },
    '1',
    'https://test.invalid/p',
    42,
  );
  assert.equal(audit.implementation, 'unverified');
  assert.ok(audit.requiresReview);
  assert.equal(audit.ci?.state, 'lookup_failed');
  assert.equal(audit.ci?.tests, undefined);
});

test('implementation audit is scoped to exact project, skips other sources and identifies missing WBS linkage', async () => {
  const { adapters, run, starts } = fixture();
  const q = schema.parse({
    label: 'GOE',
    weekly: {
      ...week,
      mode: 'wbs_gitlab',
      verifyIssues: { project: 'project', numbers: [109, 113] },
    },
  });
  Object.assign(adapters.review, {
    workbook: async () => ({
      id: 'w',
      path: 'WBS.xlsx',
      version: '1',
      rows: weeklyRows,
      valid: async () => true,
    }),
  });
  Object.assign(adapters.git, {
    read: async (_: unknown, { kind, iid }: { kind: string; iid: number }) => {
      assert.equal(kind, 'issue');
      return {
        items: [
          {
            iid,
            state: 'closed',
            title: 'Guide ' + iid,
            created_at: '2024-01-01',
          },
        ],
      };
    },
    implementation: async () => ({
      implementation: 'source_verified',
      requiresReview: true,
    }),
  });
  const result = await run(q);
  assert.ok(result.weekly);
  const wire = weeklyDelivery(result.weekly, result.sources);
  assert.deepEqual(
    wire.weekly.issueMapping.map((i) => i.tracking),
    ['wbs_link_missing', 'wbs_link_missing'],
  );
  assert.deepEqual([...starts], []);
  adapters.git.context = async () => ({
    ...ctx,
    gitlab: [binding, { ...binding, path: 'other/project' }],
  });
  assert.equal((await run(q)).status, 'select_project');
  assert.throws(() =>
    schema.parse({
      label: 'x',
      weekly: { ...week, verifyIssues: { numbers: [109] } },
    }),
  );
});

test('only a pipeline for the same SHA and project can supply a test report', async () => {
  const sha = 'a'.repeat(40);
  const mr = {
    iid: 3,
    project_id: 1,
    state: 'merged',
    sha,
    target_branch: 'main',
    head_pipeline: { id: 55, project_id: 1, sha, status: 'success' },
  };
  const calls: string[] = [];
  const audit = await inspectIssue(
    async (path) => {
      calls.push(path);
      if (path.endsWith('closed_by')) return { body: [mr] };
      if (path.endsWith('/3')) return { body: mr };
      if (path.includes('branches/')) return { body: { commit: { id: sha } } };
      if (path.endsWith('/diffs'))
        return {
          body: [
            { new_path: 'src/view.ts', diff: '+function renderPanel() {' },
          ],
        };
      if (path.endsWith('test_report_summary'))
        return {
          body: {
            total: { count: 7, success: 6, skipped: 1, error: 0, failed: 0 },
          },
        };
      return {
        body: {
          file_path: 'src/view.ts',
          encoding: 'base64',
          content: Buffer.from('function renderPanel() {').toString('base64'),
        },
      };
    },
    '1',
    'https://test.invalid/p',
    14,
  );
  assert.equal(audit.ci?.tests?.skipped, 1);
  assert.equal(audit.requiresReview, true);
  assert.equal(audit.implementation, 'source_verified');
  assert.ok(calls.includes('pipelines/55/test_report_summary'));
});

test('CI distinguishes no pipeline, skipped, pending, missing report and verified failure on a green pipeline', async () => {
  const head = { id: 7, project_id: 3, sha: 'a'.repeat(40), status: 'success' };
  const mr = { project_id: 3, sha: head.sha };
  const base = 'https://example.test/p';
  const zero = { count: 0, success: 0, skipped: 0, error: 0, failed: 0 };
  assert.equal(
    (await mergeRequestCi(async () => ({ body: [] }), mr, base)).state,
    'pipeline_not_found',
  );
  for (const [status, state] of [
    ['skipped', 'not_run'],
    ['running', 'pending'],
    ['manual', 'pending'],
  ]) {
    let calls = 0;
    const result = await mergeRequestCi(
      async () => {
        calls++;
        return { body: [] };
      },
      { ...mr, head_pipeline: { ...head, status } },
      base,
    );
    assert.equal(result.state, state);
    assert.equal(calls, 0);
  }
  const summary = async (body: unknown) =>
    mergeRequestCi(
      async () => ({ body }),
      { ...mr, head_pipeline: head },
      base,
    );
  const empty = await summary({ total: zero, test_suites: [] });
  assert.equal(empty.state, 'report_missing');
  assert.equal(empty.tests, undefined);
  const green = await summary({
    total: { ...zero, count: 3, success: 1, failed: 1, skipped: 1 },
  });
  assert.equal(green.state, 'reported');
  assert.equal(green.status, 'success');
  assert.equal(green.tests?.failed, 1);
  for (const invalid of [
    {},
    { total: { ...zero, suite_error: 'bad' } },
    { total: { ...zero, count: 1 } },
    { total: { ...zero, count: -1, failed: -1 } },
  ]) {
    assert.equal((await summary(invalid)).state, 'lookup_failed');
  }
});

test('CI classifies denials, timeouts and hidden resources at the failing stage without exposing errors', async () => {
  const head = { id: 7, project_id: 3, sha: 'a'.repeat(40), status: 'success' };
  for (const code of [401, 403, 404, 429, 502, 504]) {
    for (const stage of ['pipeline_list', 'test_report']) {
      const result = await mergeRequestCi(
        async () => {
          throw new HttpError(code, 'private');
        },
        {
          project_id: 3,
          sha: head.sha,
          head_pipeline: stage === 'test_report' ? head : undefined,
        },
        'https://example.test/p',
      );
      assert.equal(
        result.state,
        [401, 403].includes(code) ? 'permission_denied' : 'lookup_failed',
      );
      assert.equal(result.stage, stage);
      assert.equal(result.tests, undefined);
      assert.ok(!JSON.stringify(result).includes('private'));
    }
  }
  const wrong = await pipelineById(
    async () => ({ body: head }),
    '4',
    'https://example.test/p',
    7,
  );
  assert.equal(wrong.state, 'lookup_failed');
  assert.equal(
    (
      await mergeRequestCi(
        async () => ({ body: [{ ...head, sha: 'b'.repeat(40) }] }),
        head,
        'x',
      )
    ).reason,
    'identity_mismatch',
  );
});

test('issue criteria match reordered MR evidence without turning source or a checked box into a pass', async () => {
  const issue =
    '## Acceptance Criteria\n- [x] AC-1 로그인 후 메뉴\n- [ ] AC-10 작은 화면\n- [ ] 파일 삭제\n## Validation\n- [x] build';
  const mr =
    '## 수용 기준\n| 조건 | 결과 | 검수 |\n|---|---|---|\n| AC-10 작은 화면 | 일부 | 375px 미확인 |\n| AC-1 로그인 후 메뉴 | 충족 | 수동 확인 완료 |';
  const get = async () => ({
    body: {
      test_suites: [
        {
          test_cases: [
            { name: 'AC-1 login', status: 'success' },
            { name: 'AC-10 small', status: 'failed' },
          ],
        },
      ],
    },
  });
  const ci = {
    id: 3,
    state: 'reported',
    stage: 'test_report',
    reason: 'test_summary',
    tests: { count: 2, success: 1, failed: 1, error: 0, skipped: 0 },
  } as const;
  const a = await acceptance(get, issue, mr, ci);
  assert.equal(a.total, 3);
  assert.deepEqual(
    a.criteria.map((x) => x.decision),
    ['reported_met', 'failed_or_gap', 'unconfirmed'],
  );
  assert.deepEqual(
    a.criteria.map((x) => x.automation.ciResult),
    ['passed', 'failed', 'unconfirmed'],
  );
  assert.deepEqual(
    a.criteria.map((x) => x.manual),
    ['reported', 'pending', 'unconfirmed'],
  );
  const partial = await acceptance(get, issue, mr, {
    ...ci,
    tests: { ...ci.tests, count: 4, success: 3 },
  });
  assert.equal(partial.criteria[0].automation.ciResult, 'partial');
  assert.equal(criteria('## Validation\n- [x] passed').length, 0);
});

test('source links must be live at the target SHA; a test file is not a test run', async () => {
  const head = 'f'.repeat(40);
  const files = await criterionFiles(
    async (path, params) => {
      assert.equal(params?.ref, head);
      const name = decodeURIComponent(path.split('/').pop()!);
      const text = name.endsWith('test.js')
        ? 'assert.equal(localStorage.getItem(key), null);'
        : 'localStorage.setItem(key, value);';
      return {
        body: {
          file_path: name,
          encoding: 'base64',
          content: Buffer.from(text).toString('base64'),
        },
      };
    },
    'https://example.test/team/repo',
    head,
    [
      { new_path: 'guide.js', diff: '+localStorage.setItem(key, value);' },
      {
        new_path: 'guide.test.js',
        diff: '+assert.equal(localStorage.getItem(key), null);',
      },
    ],
    ['X를 누르면 다시 나오지 않는다'],
    (p) => p.endsWith('.test.js'),
  );
  const a = await acceptance(
    async () => {
      throw Error('must not read');
    },
    '## 인수 조건\n- [ ] X를 누르면 다시 나오지 않는다',
    '',
    {
      state: 'pipeline_not_found',
      stage: 'pipeline_list',
      reason: 'no_visible_pipeline_for_sha',
    },
    files,
  );
  assert.match(a.criteria[0].source[0].url, /guide.js#L1$/);
  assert.equal(a.criteria[0].automation.scripts.length, 1);
  assert.equal(a.criteria[0].automation.ciResult, 'unconfirmed');
  assert.equal(a.criteria[0].decision, 'unconfirmed');
});

test('guide evidence cites assertions rather than loading or setting up a test', async () => {
  const script = [
    "const script = read('character-guide.js');",
    'const localStorage = fakeStorage();',
    'assert.equal(first.close(), 1);',
    'assert.equal(open(page, store).guide.hidden, true);',
    'assert.doesNotMatch(home, /db-(?:helper|guide)/);',
  ].join('\n');
  const proof = await criterionFiles(
    async () => ({body:{file_path:'guide.test.js',encoding:'base64',content:Buffer.from(script).toString('base64')}}),
    'https://example.test/repo','a'.repeat(40),
    [{new_path:'guide.test.js',diff:'+test'}],
    ['메인 말풍선을 제거한다','닫으면 다시 나오지 않는다'],()=>true,
  );
  assert.match(proof[0].automation[0].url, /#L5$/);
  assert.match(proof[1].automation[0].url, /#L4$/);
});
