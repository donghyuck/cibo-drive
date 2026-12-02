// Case files and credentials are supplied locally. Logs contain no document
// names, excerpts, links, or question text.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const [, , inputFile] = process.argv;
if (!inputFile || process.argv.length !== 3)
  throw new Error('Usage: node scripts/benchmark-mcp-passages.mjs CASES.json');
const origin = new URL(process.env.CIBO_BENCH_ORIGIN ?? '');
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
if ((origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) ||
    origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
  throw new Error('Set CIBO_BENCH_ORIGIN to HTTPS or loopback HTTP');
const token = process.env.CIBO_BENCH_TOKEN ?? '';
if (!/^cibo_(?:mcp|oauth)_[A-Za-z0-9_-]{43}$/.test(token))
  throw new Error('Set CIBO_BENCH_TOKEN to a read credential');

const cases = JSON.parse(await readFile(inputFile, 'utf8'));
if (!Array.isArray(cases) || !cases.length || cases.length > 100 ||
    cases.some(row => !row || typeof row.name !== 'string' || !/^[a-z0-9-]{1,40}$/.test(row.name) ||
      typeof row.question !== 'string' || !row.question.trim() || row.question.length > 2000 ||
      !(['empty', 'nonempty'].includes(row.expected) ||
        (typeof row.expected?.title === 'string' && row.expected.title.trim() &&
          (row.expected.start === undefined || (Number.isSafeInteger(row.expected.start) && row.expected.start > 0))))) ||
    new Set(cases.map(row => row.name)).size !== cases.length ||
    new Set(cases.map(row => row.question.trim())).size !== cases.length)
  throw new Error('Use unique cases with name, question and expected empty, nonempty or title/start');

const endpoint = new URL('/api/mcp', origin);
const headers = {
  Authorization: 'Bearer ' + token,
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json',
};
const runId = 'bench-' + randomUUID();
let sequence = 0;
async function request(method, params, notification = false) {
  const id = notification ? undefined : runId + '-' + ++sequence;
  const started = performance.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
  });
  const body = await response.arrayBuffer();
  const elapsedMs = performance.now() - started;
  if (!response.ok) throw new Error('MCP HTTP ' + response.status);
  if (notification) return;
  const reply = JSON.parse(new TextDecoder().decode(body));
  if (reply.id !== id || !reply.result || reply.error || reply.result.isError)
    throw new Error('MCP response failed');
  return { id, elapsedMs, bytes: body.byteLength, data: method === 'initialize' ? reply.result : reply.result.structuredContent };
}
const { data } = await request('initialize', {
  protocolVersion: '2025-11-25',
  clientInfo: { name: 'cibo-passage-benchmark', version: '1.0.0' },
  capabilities: {},
});
headers['MCP-Protocol-Version'] = data.protocolVersion;
await request('notifications/initialized', undefined, true);

const normalizeTitle = value => value.normalize('NFC').toLowerCase();
const samples = [];
const citations = [];
let failures = 0;
for (const scenario of cases) {
  try {
    const { id, elapsedMs, bytes, data } = await request('tools/call', {
      name: 'search_passages', arguments: { question: scenario.question, limit: 5 },
    });
    if (!Array.isArray(data?.results)) throw new Error('Invalid search results');
    const hit = data.results[0];
    const expected = scenario.expected;
    const matches = expected === 'empty' ? !hit : expected === 'nonempty' ? Boolean(hit) :
      typeof hit?.name === 'string' && normalizeTitle(hit.name).includes(normalizeTitle(expected.title)) &&
      (expected.start === undefined || hit.start === expected.start);
    const sample = { scenario: scenario.name, id, elapsedMs, bytes, hits: data.results.length, matches };
    samples.push(sample);
    console.log(JSON.stringify(sample));
    if (matches && hit) citations.push({ scenario: scenario.name, hit });
  } catch {
    failures++;
    console.log(JSON.stringify({ scenario: scenario.name, error: 'search_failed' }));
  }
  await delay(350);
}

let checkedCitations = 0;
let citationFailures = 0;
for (const { scenario, hit } of citations) {
  try {
    const link = new URL(hit.previewUrl);
    const numbers = ['segment', 'offset', 'length'].map(key => link.searchParams.get(key));
    if (link.origin !== origin.origin || link.pathname !== '/' || link.searchParams.get('file') !== hit.fileId ||
        numbers.some(value => !value || !/^\d+$/.test(value))) throw new Error('Invalid citation');
    const [segment, offset, length] = numbers.map(Number);
    if (![segment, offset, length].every(Number.isSafeInteger) || length < 1) throw new Error('Invalid citation range');
    const { data } = await request('tools/call', {
      name: 'read_file_text', arguments: { fileId: hit.fileId, offset: segment, limit: 1 },
    });
    if (Number(link.searchParams.get('revision') ?? 0) !== data.revision ||
        Array.from(data.segments[0].text).slice(offset, offset + length).join('') !== hit.text)
      throw new Error('Citation differs from the source');
    checkedCitations++;
  } catch {
    citationFailures++;
    console.log(JSON.stringify({ scenario, citationVerified: false }));
  }
}
const elapsed = samples.map(x => x.elapsedMs).sort((a, b) => a - b);
const percentile = p => elapsed.length ? Math.ceil(elapsed[Math.ceil(elapsed.length * p) - 1]) : null;
const rankingFailures = samples.filter(x => !x.matches).length;
const complete = failures === 0 && samples.length >= 20;
console.log(JSON.stringify({ runId, tool: 'search_passages', samples: samples.length, failures, complete,
  p50Ms: percentile(.5), p95Ms: percentile(.95), rankingFailures, checkedCitations, citationFailures }));
if (failures || rankingFailures || citationFailures) process.exitCode = 1;
