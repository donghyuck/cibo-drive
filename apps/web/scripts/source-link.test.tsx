import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSourceLink } from '../src/features/team-drive/source-link';

const id = '12345678-1234-1234-1234-123456789abc';
const parse = (s: string) => parseSourceLink(new URLSearchParams(s));

test('source links distinguish opening a file from a zero-offset citation', () => {
  assert.deepEqual(parse(''), { kind: 'none' });
  assert.deepEqual(parse('file=' + id), { kind: 'file', id });
  assert.deepEqual(parse('file=' + id + '&revision=2'), {
    kind: 'passage',
    id,
    revision: 2,
    segment: 0,
    offset: 0,
    length: 0,
  });
  assert.equal(parse('file=' + id + '&segment=8192&offset=4&length=3').kind, 'passage');
});

test('malformed source links fail before any preview request', () => {
  assert.equal(parse('file=invalid').kind, 'invalid');
  for (const query of ['segment=8193', 'length=-1', 'offset=0.5', 'offset=9007199254740992']) {
    assert.equal(parse('file=' + id + '&' + query).kind, 'invalid');
  }
});
