import type pg from 'pg';
import { timed } from './mcp-timing.js';
import { HttpError, transaction } from './drive-db.js';
import { storageOwnedBy } from './object-storage.js';

import type { Usage, UsageScope } from './embedding-usage.js';
class MissingEmbeddingKey extends HttpError {
  constructor() { super(503,'운영관리에서 임베딩 API 키를 등록하세요.'); }
}
export function embeddingProvider(
  env: NodeJS.ProcessEnv,
  record?: (usage: Usage) => Promise<void>,
  currentKey?: (tx?:pg.PoolClient) => Promise<string | undefined>,
) {
  const model = env.CIBO_EMBED_MODEL;
  if (!model) return;
  const endpoint = env.CIBO_EMBED_URL || 'https://api.openai.com/v1/embeddings';
  const initialKey = env.CIBO_EMBED_API_KEY;
  if (new URL(endpoint).hostname === 'api.openai.com' && !initialKey && !currentKey)
    throw new Error('CIBO_EMBED_API_KEY is required for OpenAI');
  const dimensions = Number(env.CIBO_EMBED_DIMENSIONS || 1536);
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 8192)
    throw new Error('Invalid CIBO_EMBED_DIMENSIONS');
  const url = new URL(endpoint);
  const isOpenAI = url.origin === 'https://api.openai.com';
  const override = env.CIBO_EMBED_USD_PER_MILLION?.trim();
  const publicRates: Record<string, number> = {
    'text-embedding-3-small': 0.02,
    'text-embedding-3-large': 0.13,
  };
  const rate = override
    ? Number(override)
    : isOpenAI
      ? (publicRates[model] ?? null)
      : null;
  if (rate !== null && (!Number.isFinite(rate) || rate < 0))
    throw new Error('Invalid embedding price');
  return {
    model: model + '@' + dimensions,
    async embed(input: string[], scope?: UsageScope, tx?:pg.PoolClient): Promise<number[][]> {
      const key = currentKey ? await currentKey(tx) : initialKey;
      if (isOpenAI && !key) throw new MissingEmbeddingKey();
      const result = await timed('embedding_http', async () => {
        const res = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
          headers: {
            'Content-Type': 'application/json',
            ...(key && { Authorization: 'Bearer ' + key }),
          },
          body: JSON.stringify({ input, model, encoding_format: 'float', ...(isOpenAI && model.startsWith('text-embedding-3-')?{dimensions}:{}) }),
        });
        if (!res.ok) throw new Error('Embedding HTTP ' + res.status);
        return res.json();
      });
      if (scope && record) {
        const reported =
          result.usage?.total_tokens ?? result.usage?.prompt_tokens;
        await timed('embedding_usage', () =>
          record({
            ...scope,
            provider: url.hostname,
            model: typeof result.model === 'string' ? result.model : model,
            dimensions,
            rate: result.model === model ? rate : null,
            tokens:
              Number.isSafeInteger(reported) && reported >= 0 ? reported : null,
          }),
        );
      }
      if (
        result.model !== model ||
        !Array.isArray(result.data) ||
        result.data.length !== input.length
      )
        throw new Error('Unexpected embedding response');
      return result.data
        .sort((a: { index: number }, b: { index: number }) => a.index - b.index)
        .map((item: { index: number; embedding: number[] }, index: number) => {
          const v = item.embedding;
          if (
            item.index !== index ||
            !Array.isArray(v) ||
            v.length !== dimensions ||
            !v.every(
              (n) => typeof n === 'number' && Number.isFinite(Math.fround(n)),
            ) ||
            !v.some((n) => Math.fround(n) !== 0)
          )
            throw new Error('Invalid embedding vector');
          return v;
        });
    },
  };
}

export type EmbeddingProvider = NonNullable<
  ReturnType<typeof embeddingProvider>
>;

export async function indexNext(db: pg.Pool, provider: EmbeddingProvider) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } = await client.query(
      `SELECT t.artcl_idntfr id,a.doc_space_idntfr space,t.idx_mdl_nm model,jsonb_array_length(t.srch_sctn_list) total
       FROM doc_artcl_txt t JOIN doc_artcl a USING (artcl_idntfr)
       WHERE t.prcs_stts_cd='ready' AND t.srch_sctn_list IS NOT NULL AND a.del_grp_idntfr IS NULL
       AND (t.idx_stts_cd='pending' OR t.idx_mdl_nm IS DISTINCT FROM $1)
       ORDER BY t.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`,
      [provider.model],
    );
    if (!job) return false;
    if (job.model !== provider.model)
      await client.query('DELETE FROM doc_sctn_idx WHERE artcl_idntfr=$1', [
        job.id,
      ]);
    const {
      rows: [progress],
    } = await client.query(
      'SELECT COALESCE(MAX(sctn_sn)+1,0) AS next FROM doc_sctn_idx WHERE artcl_idntfr=$1',
      [job.id],
    );
    const { rows } = await client.query(
      `SELECT i, srch_sctn_list->i->>'text' AS text FROM doc_artcl_txt,
       generate_series($2::int,least($2::int+7,$3::int-1)) i WHERE artcl_idntfr=$1 ORDER BY i`,
      [job.id, progress.next, job.total],
    );
    if (rows.length) {
      let vectors: number[][];
      try {
        vectors = await provider.embed(
          rows.map((r) => r.text),
          { space: job.space, purpose: 'index' }, client,
        );
      } catch (err) {
        if (err instanceof MissingEmbeddingKey) throw err;
        // Provider error bodies may contain document content or credentials.
        const message =
          err instanceof Error && /^Embedding HTTP \d{3}$/.test(err.message)
            ? err.message
            : '임베딩 요청 또는 응답 검증 실패';
        await client.query(
          "UPDATE doc_artcl_txt SET idx_stts_cd='failed',idx_mdl_nm=$2,idx_fail_rsn=$3 WHERE artcl_idntfr=$1",
          [job.id, provider.model, message],
        );
        return true;
      }
      for (const [n, row] of rows.entries())
        await client.query(
          'INSERT INTO doc_sctn_idx VALUES ($1,$2,$3::real[])',
          [job.id, row.i, vectors[n]],
        );
    }
    await client.query(
      'UPDATE doc_artcl_txt SET idx_stts_cd=$2,idx_mdl_nm=$3,idx_fail_rsn=NULL WHERE artcl_idntfr=$1',
      [
        job.id,
        progress.next + rows.length === job.total ? 'ready' : 'pending',
        provider.model,
      ],
    );
    return true;
  }).catch(error=>{
    // Roll back all job mutations until the first managed key is available.
    if (error instanceof MissingEmbeddingKey) return false;
    throw error;
  });
}

export async function retryIndex(db: pg.Pool, id: string, space?: number) {
  const result = await db.query(
    `UPDATE doc_artcl_txt t SET idx_stts_cd='pending',idx_fail_rsn=NULL FROM doc_artcl a
      WHERE a.artcl_idntfr=t.artcl_idntfr AND t.artcl_idntfr=$1 AND t.idx_stts_cd='failed'
      AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL
      AND ($2::int IS NULL OR (a.doc_space_idntfr=$2 AND ${storageOwnedBy('a.storage_id', '$2')}))`,
    [id, space ?? null],
  );
  return result.rowCount === 1;
}

export function startIndexing(db: pg.Pool, current: ()=>EmbeddingProvider|undefined) {
  async function tick() {
    let more = false;
    try {
      const provider=current();
      if(provider)more = await indexNext(db, provider);
    } catch {
      console.error('Embedding queue unavailable');
    }
    setTimeout(tick, more ? 0 : 3000).unref();
  }
  void tick();
}
