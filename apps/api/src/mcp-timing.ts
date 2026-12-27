import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto';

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
  correlation?:ReturnType<typeof correlation>;
  benchmarkRequestId?: string;
  vectorCache?: 'hit' | 'miss';
  parallel?: Array<{index:number; expanded?:boolean; ms:number; stages:Trace['stages']; vectorCache?:Trace['vectorCache']}>;
  answerPlan?: {action:string; gaps:{index:number;reasons:string[]}[]; verifiedEnds:{index:number;resultIndex:number}[]};
  weeklyCoverage?:{rows:number;examples:number;delayed:number;check:number;requests:number};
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
export function recordMcpEvidence(items: {fileId: string; previewUrl: string; text: string; offset?:number;cellCitations?:{offset:number;length:number;previewUrl:string}[]}[]) {
  const trace = mcpTrace.getStore();
  if (!trace) return;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  trace.evidence = items.flatMap(item=>{
    if(!item.cellCitations?.length)return [item];
    const chars=Array.from(item.text);
    return [item,...item.cellCitations.map(c=>{
      const at=c.offset-(item.offset??0);
      return {fileId:item.fileId,previewUrl:c.previewUrl,text:chars.slice(at,at+c.length).join('')};
    })];
  }).filter(item => item.text.length > 0).map(item => ({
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

// Count follow-ups even when a provider has no passage trace. A client-supplied
// tool name may contain sensitive text, so only emit known constant names.
const sourceTools = new Set([
  'get_label_context', 'search_label_evidence', 'search_files', 'search_passages',
  'read_file_text', 'list_folder', 'get_file_metadata', 'list_gitlab_projects',
  'read_gitlab_project', 'list_google_svn_bindings', 'review_google_svn_changes',
  'list_mail_accounts', 'list_mail_folders', 'search_mail', 'read_mail',
  'read_mail_attachment', 'list_mybox_folders', 'browse_mybox', 'read_mybox_file',
]);

export function traceToolCall(request: {method?: unknown; params?: {name?: unknown}} | null) {
  const trace = mcpTrace.getStore();
  if (!trace || request?.method !== 'tools/call') return;
  const name = request.params?.name;
  trace.tool = typeof name === 'string' && sourceTools.has(name) ? name : 'other_tool';
}

// Optional client identifiers are attribution hints only, never authorization.
// Use an ephemeral per-process key so no raw tokens, client IDs or prompts
// are logged. Missing turn IDs must not be deduced from time alone.
const traceKey = randomBytes(32);
export function correlation(tool:string,tokenHash:string,headers:Record<string,unknown>,meta?:Record<string,unknown>) {
  const tag=(kind:string,...values:unknown[])=>{
    const v=values.find(x=>typeof x==='string'&&x.length>0&&x.length<=256);
    return typeof v==='string' ? createHmac('sha256',traceKey).update(JSON.stringify([kind,tokenHash,v])).digest('hex').slice(0,32) : undefined;
  };
  const category=tool==='search_label_evidence'?'multi_source':
    tool.includes('mail')?'mail':tool.includes('gitlab')||tool.includes('svn')||tool.includes('mybox')?'external':
    tool==='other_tool'?'other':'document';
  return {callId:randomUUID(),category,connection:tag('connection','mcp'),
    conversation:tag('conversation',headers['openai-conversation-id'],meta?.['openai/conversationId'],meta?.['openai/conversation_id']),
    turn:tag('turn',headers['openai-turn-id'],meta?.['openai/turnId'],meta?.['openai/turn_id']),
    session:tag('session',headers['mcp-session-id'],meta?.['openai/session'],meta?.['openai/sessionId'])};
}
