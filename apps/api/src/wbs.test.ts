import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wbsTasks, reconcileWbs, type SheetRow } from './wbs.js';
import {
  identifiers,
  issueSignals,
  suggest,
  taskSignals,
} from './issue-mapping.js';
import { weeklyReport, weeklyDelivery } from './weekly-review.js';
const row = (
  row: number,
  cells: Record<string, string>,
  sheet = '공정계획',
): SheetRow => ({ row, cells, sheet, epoch: false });
const header = row(5, {
  A: 'WBS',
  B: '작업명',
  C: '담당 직무',
  D: '계획 시작',
  E: '계획 완료',
  F: '계획진척률',
  G: '12/17 산정률',
  H: '실제 완료',
  I: '실제진척률',
});
const values = {
  A: '3.1',
  B: 'SSO 로그인 검증',
  C: '개발',
  D: '46321',
  E: '2026-12-25',
  F: '1',
  G: '1',
};
const read = (cells: Record<string, string>) =>
  wbsTasks([header, row(7, { ...values, ...cells })], ['SSO'], '2026-12-26')[0];
test('dates, percentages and owner roles are attributed to literal WBS cells', () => {
  const x = read({ I: '0.45' });
  assert.equal(x.start, '2026-10-26');
  assert.equal(x.ownerColumn, '담당 직무');
  assert.equal(x.cells.progress, '공정계획!I7');
  assert.equal(x.actual, 45);
  assert.equal(x.status, 'past_due_incomplete');
  assert.equal(read({ I: '0' }).actual, 0);
  assert.equal(read({ I: '20%' }).actual, 20);
  assert.equal(read({ I: '100' }).status, 'reported_complete');
  assert.equal(read({ E: '2026-12-26' }).status, 'not_past_due');
  assert.equal(read({ H: '2026-12-26' }).status, 'completed_late');
  assert.equal(read({ E: '2026-02-30' }).status, 'unknown_due');
});
test('estimates, planned rates, old and future records never become current progress', () => {
  const x = wbsTasks(
    [
      header,
      row(7, values),
      row(
        2,
        { J: '기준일', K: 'WBS ID', L: '작업명', M: '실적률' },
        '진척현황',
      ),
      row(3, { J: '2026-12-01', K: '3.1', L: values.B, M: '0.4' }, '진척현황'),
      row(4, { J: '2027-01-01', K: '3.1', L: values.B, M: '1' }, '진척현황'),
    ],
    ['로그인'],
    '2026-12-26',
  )[0];
  assert.equal(x.actual, null);
  assert.equal(x.estimate, 100);
  assert.equal(x.previous?.actual, 40);
  assert.equal(x.previous?.ref, '진척현황!M3');
  assert.equal(x.status, 'past_due_needs_confirmation');
  assert.ok(read({ C: '' }).missing.includes('owner'));
});
test('explicit IDs, topic-only matches and missing external evidence remain distinct', () => {
  const x = read({ I: '35%' });
  const source = {
    source: 'gitlab',
    status: 'ok',
    limited: true,
    items: [
      { id: '1', citation: '#1', text: 'WBS 3.1 closed' },
      { id: '2', citation: '#2', text: 'WBS 3.10 다른 업무' },
      { id: '3', citation: '#3', text: 'SSO 점검 요청' },
    ],
  };
  const report = reconcileWbs(
    [{ task: x, citation: '공정계획!7' }],
    [source],
    ['SSO'],
  );
  assert.equal(report.rows[0].status, 'past_due_incomplete');
  assert.deepEqual(
    report.rows[0].links.map((l) => l.match),
    ['wbs_id', 'topic_only'],
  );
  assert.deepEqual(report.unconfirmed, ['#2', '#3']);
  assert.ok(report.partial);
});

test('separate dependency tables do not supply completion dates; alternate submission labels do not duplicate tasks', () => {
  const tasks = wbsTasks(
    [
      header,
      row(6, values),
      row(9, { A: '선행 ID', B: '후행 ID', E: '선행 시작', H: '후행 완료' }),
      row(10, { A: '2.1', B: '3.1', E: '2026-12-12', H: '2026-12-21' }),
      row(
        5,
        { A: 'WBS', B: '작업명', D: '계획 시작', E: '계획 완료' },
        '제출용 공정표',
      ),
      row(7, { ...values, B: '로그인 검증' }, '제출용 공정표'),
    ],
    [],
    '2026-12-27',
    undefined,
    true,
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].done, null);
  assert.equal(tasks[0].name, values.B);
});

test('screen ranges, requirement conflicts and independent feature wording', () => {
  assert.deepEqual(identifiers('CMP-019·021~024, BO-010·BO-012'), [
    'CMP-019',
    'CMP-021',
    'CMP-022',
    'CMP-023',
    'CMP-024',
    'BO-010',
    'BO-012',
  ]);
  const task = taskSignals('이상치 검토', 'SFR-공통-017-02 CMP-015');
  assert.equal(
    suggest(task, issueSignals('이상 응답', 'SFR-공통-017-02 CMP-015'))?.match,
    'identifier',
  );
  assert.equal(
    suggest(task, issueSignals('이상 응답', 'SFR-공통-017-03 CMP-015'))?.match,
    'conflict',
  );
  assert.equal(
    suggest(task, issueSignals('이상 응답 확인 요청', ''))?.match,
    'feature',
  );
  assert.equal(
    suggest(
      taskSignals('지역 통계 대시보드', ''),
      issueSignals('대시보드형 메인 시안', ''),
    ),
    undefined,
  );
});

test('weekly delivery distinguishes direct, ambiguous, scope and missing evidence without inheriting completion', () => {
  const rows = [
    row(1, {
      A: 'WBS',
      B: '작업명',
      C: '화면 ID',
      D: '계획 완료',
      E: '완료·확인 기준',
      F: '요구사항 번호',
    }),
    row(2, { A: '4', B: '구현', D: '2026-12-30' }),
    row(3, {
      A: '4.4',
      B: '교육 전후 진단',
      C: 'CMP-012',
      F: 'SFR-공통-017-02',
      D: '2026-12-21',
    }),
    row(4, {
      A: '4.5',
      B: '결과 처리',
      C: 'CMP-012',
      E: '진단 결과 조회',
      D: '2026-12-22',
    }),
  ];
  const plans = wbsTasks(rows, [], '2026-12-27', undefined, true).map(
    (task) => ({ task, citation: 'w!' + task.row }),
  );
  const items = [
    'WBS 4.4',
    'WBS 4.5.1',
    'CMP-012',
    '진단결과 팝업',
    '무관한 요청',
    'SFR-공통-017-02',
    'WBS 4',
  ].map((title, i) => ({
    id: String(i),
    citation: 'issue/' + i,
    text: title,
    signals: issueSignals(title, ''),
  }));
  const sources = [
    { source: 'gitlab', scope: 'label', status: 'ok', limited: false, items },
    { source: 'wbs', scope: 'label', status: 'ok', limited: false, items: [] },
  ];
  const report = weeklyReport(
    { start: '2026-12-21', end: '2026-12-27' },
    plans,
    sources,
  );
  assert.deepEqual(report.possibleOmissions, ['issue/4']);
  assert.equal(report.coverage.parentRows, 1);
  const wire = weeklyDelivery(report, sources);
  assert.deepEqual(
    wire.weekly.issueMapping.map((x) => x.status),
    [
      'direct',
      'broader_scope',
      'ambiguous',
      'similar_function',
      'unmapped',
      'direct',
      'broader_scope',
    ],
  );
  assert.equal(wire.weekly.issueMapping[3].candidates[0].parent, '4');
  assert.equal(wire.weekly.issueMapping[3].candidates[0].row, '공정계획!4');
  assert.equal(wire.weekly.coverage.completedThisWeek, 0);
});
