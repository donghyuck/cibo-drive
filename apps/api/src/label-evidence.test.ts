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
