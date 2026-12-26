import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wbsTasks, reconcileWbs, type SheetRow } from './wbs.js';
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
