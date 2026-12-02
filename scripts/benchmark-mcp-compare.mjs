import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const cases = [
  ['criticism', '비평', '비평에 대한 서적이 있는지 확인하고 핵심 메시지를 알려줘.'],
  ['python', '파이썬', '파이썬 입문 책을 추천하고 핵심을 알려줘.'],
  ['ai', 'AI', 'AI의 사회와 산업 변화를 다룬 책의 핵심 메시지는?'],
  ['absent', '바이올린 활의 송진', '바이올린 활에 송진을 바르는 기술을 전문적으로 다룬 책은?'],
];

const origin = new URL(process.env.CIBO_BENCH_ORIGIN ?? '');
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
if ((origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) ||
    origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('CIBO_BENCH_ORIGIN must be an HTTPS origin or loopback HTTP origin');
}
const token = process.env.CIBO_BENCH_TOKEN ?? '';
if (!/^cibo_(?:mcp|oauth)_[A-Za-z0-9_-]{43}$/.test(token)) {
  throw new Error('Set CIBO_BENCH_TOKEN to a Cibo Drive read credential');
}
const mode = process.env.CIBO_BENCH_MODE ?? 'compact';
if (!['compact', 'detailed'].includes(mode)) throw new Error('Invalid CIBO_BENCH_MODE');
const repetitions = Number(process.env.CIBO_BENCH_REPETITIONS ?? 5);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10) {
  throw new Error('CIBO_BENCH_REPETITIONS must be between 1 and 10');
}

const endpoint = new URL('/api/mcp', origin);
const headers = {
  Authorization: 'Bearer ' + token,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
let requestNumber = 0;
const runId = 'bench-' + randomUUID();
async function send(method, params, notification = false) {
  const id = notification ? undefined : runId + '-' + ++requestNumber;
  const started = performance.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = await response.arrayBuffer();
  const elapsed = performance.now() - started;
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const reply = body.byteLength ? JSON.parse(new TextDecoder().decode(body)) : null;
  if (id && (!reply || reply.id !== id || reply.error || reply.result?.isError)) {
    throw new Error(method + ' failed or returned an invalid JSON-RPC response');
  }
  return { id, elapsed, bytes: body.byteLength, result: reply?.result };
}

const initialized = await send('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'cibo-compare-benchmark', version: '1.0.0' },
});
headers['MCP-Protocol-Version'] = initialized.result.protocolVersion;
await send('notifications/initialized', undefined, true);

const samples = [];
let failures = 0;
for (let trial = 1; trial <= repetitions; trial++) {
  for (const [scenario, topic, question] of cases) {
    try {
      const { id, elapsed, bytes, result } = await send('tools/call', {
        name: 'compare_documents',
        arguments: { topic, question, limit: 5, ...(mode === 'compact' ? { responseMode: mode } : {}) },
      });
      const books = result?.structuredContent?.books;
      if (!Array.isArray(books)) throw new Error('Missing structured book results');
      const sample = { scenario, trial, id, elapsedMs: elapsed, bytes, candidates: books.length };
      samples.push(sample);
      console.log(JSON.stringify(sample));
    } catch (error) {
      failures++;
      console.log(JSON.stringify({ scenario, trial, error: error.message }));
    }
    if (trial !== repetitions || scenario !== 'absent') await delay(1000);
  }
}

const times = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
const percentile = (p) => times.length ? Math.ceil(times[Math.ceil(times.length * p) - 1]) : null;
const maxBytes = samples.length ? Math.max(...samples.map(sample => sample.bytes)) : null;
const p95 = percentile(.95);
const complete = failures === 0 && samples.length >= 20;
console.log(JSON.stringify({ runId, mode, samples: samples.length, failures, p50Ms: percentile(.5), p95Ms: p95,
  maxBytes, complete, meetsMeasuredHttpTarget: complete && p95 <= 1000,
  meetsMeasuredCompactBudget: mode === 'compact' ? complete && maxBytes <= 5000 : null }));
if (failures) process.exitCode = 1;
