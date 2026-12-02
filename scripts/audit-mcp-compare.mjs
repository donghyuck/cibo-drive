import { readFileSync } from 'node:fs';

const [clientFile, serverFile] = process.argv.slice(2);
if (!clientFile || !serverFile || process.argv.length !== 4) {
  throw new Error('Usage: node scripts/audit-mcp-compare.mjs CLIENT.jsonl SERVER.log');
}
function records(path) {
  return readFileSync(path, 'utf8').split('\n').flatMap(line => {
    // Docker Compose may prefix the one-line JSON application logs.
    const body = line.replace(/^\s*[\w.-]+\s+\|\s*/, '').trim();
    if (!body.startsWith('{')) return [];
    try {
      return [JSON.parse(body)];
    } catch {
      throw new Error('Invalid one-line JSON in benchmark input');
    }
  });
}
const client = records(clientFile);
const server = new Map();
for (const row of records(serverFile)) {
  if (row.event !== 'mcp_timing' || row.tool !== 'compare_documents' || !row.requestId) continue;
  if (!server.has(row.requestId)) server.set(row.requestId, []);
  server.get(row.requestId).push(row);
}
const summaries = client.filter(row => typeof row.runId === 'string');
if (summaries.length !== 1) throw new Error('Expected one benchmark run in the client log');
const [summary] = summaries;
const scenarios = ['criticism', 'python', 'ai', 'absent'];
const samples = client.filter(row => Object.hasOwn(row, 'elapsedMs'));
const problems = new Set();
if (summary.mode !== 'compact') problems.add('expected_compact_mode');
if (!summary.complete || summary.failures !== 0 || summary.samples !== samples.length) {
  problems.add('incomplete_client_run');
}
const runIdPattern = /^bench-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
if (!runIdPattern.test(summary.runId)) problems.add('invalid_run_id');
const seen = new Set();
const trials = new Set();
const matched = [];
const finite = n => Number.isFinite(n) && n >= 0;
for (const row of samples) {
  if (typeof row.id !== 'string' || !row.id.startsWith(summary.runId + '-') ||
      seen.has(row.id) || !scenarios.includes(row.scenario) ||
      !Number.isInteger(row.trial) || row.trial < 1 || row.trial > 10 ||
      !finite(row.elapsedMs) || !Number.isSafeInteger(row.bytes) || row.bytes < 1) {
    problems.add('invalid_client_sample');
    continue;
  }
  seen.add(row.id);
  const trial = row.scenario + ':' + row.trial;
  if (trials.has(trial)) problems.add('duplicate_scenario_trial');
  trials.add(trial);
  const logs = server.get(row.id) ?? [];
  if (logs.length !== 1) {
    problems.add('missing_or_duplicate_server_sample');
    continue;
  }
  const [log] = logs;
  if (log.status !== 200 || !finite(log.ms) || log.bytes !== row.bytes) {
    problems.add('server_response_mismatch');
    continue;
  }
  if (log.vectorCache !== 'miss' || !finite(log.stages?.embedding_http) ||
      !finite(log.stages?.authentication) || !finite(log.stages?.transport_after_tool)) {
    problems.add('missing_cold_path_evidence');
    continue;
  }
  matched.push({ row, log });
}
const repetitionCount = samples.length / scenarios.length;
if (!Number.isInteger(repetitionCount) || repetitionCount < 5 || repetitionCount > 10 ||
    trials.size !== samples.length ||
    scenarios.some(scenario => Array.from({length:repetitionCount}, (_, i) => i + 1)
      .some(trial => !trials.has(scenario + ':' + trial)))) {
  problems.add('incomplete_scenario_coverage');
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return Math.ceil(sorted[Math.ceil(sorted.length * p) - 1]);
}
const serverMs = matched.map(({ log }) => log.ms);
const clientMs = matched.map(({ row }) => row.elapsedMs);
const serverP95Ms = percentile(serverMs, .95);
const clientP95Ms = percentile(clientMs, .95);
const maxBytes = matched.length ? Math.max(...matched.map(({ row }) => row.bytes)) : null;
const complete = !problems.size && matched.length === samples.length;
console.log(JSON.stringify({
  runId: summary.runId,
  checkedColdSamples: matched.length,
  complete,
  serverP50Ms: percentile(serverMs, .5),
  serverP95Ms,
  clientP50Ms: percentile(clientMs, .5),
  clientP95Ms,
  maxBytes,
  meetsServerP95Target: complete && serverP95Ms <= 1000,
  meetsHttpP95Target: complete && clientP95Ms <= 1000,
  meetsCompactBudget: complete && maxBytes <= 5000,
  problems: [...problems],
}, null, 2));
if (!complete || serverP95Ms > 1000 || clientP95Ms > 1000 || maxBytes > 5000) {
  process.exitCode = 1;
}
