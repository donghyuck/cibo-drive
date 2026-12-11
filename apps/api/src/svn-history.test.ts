import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvnHistory, svnAddress } from './svn-history.js';

const root = svnAddress('https://svn.example.test/repo');
const folder = svnAddress('https://svn.example.test/repo/branch');
const log = '<S:log-report xmlns:S="svn:" xmlns:D="DAV:">' +
  '<S:log-item><D:version-name>42</D:version-name><D:creator-displayname>reader</D:creator-displayname>' +
  '<S:date>2026-12-10T10:00:00.000000Z</S:date><D:comment>설계 &amp; 문서</D:comment></S:log-item></S:log-report>';

test('SVN requests only the configured path, has fixed limits and parses revision metadata', async () => {
  const read = createSvnHistory(() => [root], async (url, init) => {
    assert.equal(String(url), folder.href);
    assert.equal(init?.method, 'REPORT');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from('reader:secret').toString('base64'));
    assert.match(String(init?.body), /<S:limit>(?:1|20)<\/S:limit><S:strict-node-history\/><S:path\/>/);
    assert.doesNotMatch(String(init?.body), /discover-changed-paths/);
    return new Response(log);
  });
  await read(folder, 'reader', 'secret', true);
  assert.deepEqual(await read(folder, 'reader', 'secret'), [{
    revision: '42', author: 'reader', date: '2026-12-10T10:00:00.000000Z', message: '설계 & 문서',
  }]);
});

test('SVN refuses unrelated addresses, credentials in URLs and ambiguous path separators', async () => {
  const read = createSvnHistory(() => [root], async () => { assert.fail('unexpected network request'); });
  for (const address of ['https://svn.example.test/repo-other', 'https://other.example.test/repo', 'https://svn.example.test/repo/../private'])
    await assert.rejects(read(svnAddress(address), 'reader', 'secret'), { status: 403 });
  for (const address of ['http://svn.example.test', 'file:///repo', 'https://user:p@svn.example.test/repo', 'https://svn.example.test/repo/%252f', 'https://svn.example.test/repo?x=y'])
    assert.throws(() => svnAddress(address));
});

test('SVN bounds in-flight reads and rejects unsupported or oversized responses', async () => {
  const oversize = createSvnHistory(() => [root], async () => new Response('x'.repeat(256 * 1024 + 1)));
  await assert.rejects(oversize(folder, 'reader', 'secret'), { status: 502 });
  const xmlWithDoctype = createSvnHistory(() => [root], async () => new Response('<!DOCTYPE log>' + log));
  await assert.rejects(xmlWithDoctype(folder, 'reader', 'secret'), { status: 502 });
  const forbidden = createSvnHistory(() => [root], async () => new Response(null, { status: 403 }));
  await assert.rejects(forbidden(folder, 'reader', 'secret'), { status: 422 });
  const empty = createSvnHistory(() => [root], async (_url, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return new Response('<S:log-report xmlns:S="svn:"/>');
  });
  assert.deepEqual(await empty(folder, '', ''), []);

  let done!: () => void;
  const hold = new Promise<void>((resolve) => { done = resolve; });
  const limited = createSvnHistory(() => [root], async () => { await hold; return new Response(log); });
  const running = [limited(folder, 'reader', 'secret'), limited(folder, 'reader', 'secret')];
  try { await assert.rejects(limited(folder, 'reader', 'secret'), { status: 429 }); }
  finally { done(); }
  await Promise.all(running);
});

test('SVN looks up the allowlist for every request using the same reader', async () => {
  let roots: URL[] = [];
  let requests = 0;
  const read = createSvnHistory(async () => roots, async () => { requests++; return new Response(log); });
  await assert.rejects(read(folder, 'reader', 'secret'), { status: 403 });
  roots = [root];
  assert.equal((await read(folder, 'reader', 'secret')).length, 1);
  roots = [];
  await assert.rejects(read(folder, 'reader', 'secret'), { status: 403 });
  assert.equal(requests, 1);
});
