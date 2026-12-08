import { AsyncLocalStorage } from 'node:async_hooks';

type Phase =
  | 'authentication'
  | 'upload_policy'
  | 'embedding_http'
  | 'embedding_usage'
  | 'embedding'
  | 'concept_lookup'
  | 'database_search'
  | 'evidence_projection'
  | 'first_read'
  | 'response_encoding'
  | 'transport_after_tool';
type Trace = {
  start: number;
  stages: Partial<Record<Phase, number>>;
  tool?: string;
  benchmarkRequestId?: string;
  vectorCache?: 'hit' | 'miss';
  resultReady?: number;
};
export const mcpTrace = new AsyncLocalStorage<Trace>();

export function traceEnabled() {
  return process.env.CIBO_MCP_TIMING === 'true';
}
export function timedSync<T>(phase: Phase, fn: () => T): T {
  const trace = mcpTrace.getStore();
  if (!trace) return fn();
  const started = performance.now();
  try {
    return fn();
  } finally {
    trace.stages[phase] =
      (trace.stages[phase] ?? 0) + performance.now() - started;
  }
}
export async function timed<T>(phase: Phase, fn: () => Promise<T>): Promise<T> {
  const trace = mcpTrace.getStore();
  if (!trace) return fn();
  const started = performance.now();
  try {
    return await fn();
  } finally {
    trace.stages[phase] =
      (trace.stages[phase] ?? 0) + performance.now() - started;
  }
}
