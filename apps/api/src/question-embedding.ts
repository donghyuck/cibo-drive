import { createHash } from 'node:crypto';
import type { EmbeddingProvider } from './embeddings.js';
import { mcpTrace, timed } from './mcp-timing.js';

const maximum = 32;
const ttlMs = 5 * 60_000;
type Entry = { expires: number; vector: Promise<number[]> };
const caches = new WeakMap<EmbeddingProvider, Map<string, Entry>>();

export async function questionEmbedding(
  provider: EmbeddingProvider,
  space: number,
  question: string,
  scope: 'compare' | 'compare-web' | 'mcp' | 'web',
  folderId?: string,
) {
  const embed = async () =>
    (
      await timed('embedding', () =>
        provider.embed([question], {
          space,
          purpose: scope === 'web' || scope === 'compare-web' ? 'web' : 'mcp',
        }),
      )
    )[0];
  const trace = mcpTrace.getStore();
  const cacheSetting =
    scope === 'compare' || scope === 'compare-web'
      ? process.env.CIBO_COMPARE_CACHE
      : process.env.CIBO_SEARCH_CACHE;
  if (cacheSetting === 'false') {
    if (trace) trace.vectorCache = 'miss';
    return embed();
  }
  let cache = caches.get(provider);
  if (!cache) {
    cache = new Map();
    caches.set(provider, cache);
  }
  // Scope embeddings to the space and provider instance. No retrieved data or
  // permission decision is cached. Candidate SQL checks authorization again.
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        provider.model,
        scope,
        space,
        folderId ?? null,
        question,
      ]),
    )
    .digest('hex');
  const previous = cache.get(key);
  cache.delete(key);
  if (previous && previous.expires > Date.now()) {
    if (trace) trace.vectorCache = 'hit';
    cache.set(key, previous);
    return previous.vector;
  }
  if (trace) trace.vectorCache = 'miss';
  while (cache.size >= maximum) cache.delete(cache.keys().next().value!);
  const vector = embed();
  cache.set(key, { expires: Date.now() + ttlMs, vector });
  try {
    return await vector;
  } catch (e) {
    if (cache.get(key)?.vector === vector) cache.delete(key);
    throw e;
  }
}
