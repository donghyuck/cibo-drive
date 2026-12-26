import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

type Phase =
  | 'authentication'
  | 'upload_policy'
  | 'embedding_http'
  | 'embedding_usage'
  | 'embedding'
  | 'concept_lookup'
  | 'identity_lookup'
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
  parallel?: Array<{index:number; expanded?:boolean; ms:number; stages:Trace['stages']; vectorCache?:Trace['vectorCache']}>;
  answerPlan?: {action:string; gaps:{index:number;reasons:string[]}[]; verifiedEnds:{index:number;resultIndex:number}[]};
  labelSources?:Array<{source:string;scope:string;status:string;ms:number;limited:boolean;evidence:Array<{idHash:string;citationHash:string;textHash:string;metadataOnly:boolean}>}>;
  resultReady?: number;
  evidence?: Array<{fileHash: string; citationHash: string; textHash: string}>;
  discovery?: Array<{index?:number;status?:string;fileHashes:string[]}>;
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

// Trace the evidence sent in the MCP result without logging titles, text, URLs, or tokens.
export function recordMcpEvidence(items: {fileId: string; previewUrl: string; text: string}[]) {
  const trace = mcpTrace.getStore();
  if (!trace) return;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  trace.evidence = items.filter(item => item.text.length > 0).map(item => ({
    fileHash: digest(item.fileId),
    citationHash: digest(item.previewUrl),
    textHash: digest(item.text),
  }));
}

// Distinguish authorized document metadata returned from actual evidence text.
export function recordMcpDiscovery(targets:{index?:number;status?:string;fileIds:string[]}[]) {
  const trace=mcpTrace.getStore();
  if(!trace)return;
  trace.discovery=targets.map(({fileIds,...target})=>({...target,fileHashes:[...new Set(fileIds)].map(id=>createHash('sha256').update(id).digest('hex'))}));
}
