import { Router } from 'express';
import type pg from 'pg';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';
import { embeddingProvider } from './embeddings.js';
import { HttpError } from './drive-db.js';
import { requireMasterKey } from './storage-admin.js';

function embeddingContext(env: NodeJS.ProcessEnv) {
  return JSON.stringify([
    'embedding',
    env.CIBO_EMBED_URL || 'https://api.openai.com/v1/embeddings',
    env.CIBO_EMBED_MODEL,
    Number(env.CIBO_EMBED_DIMENSIONS || 1536),
  ]);
}
export function currentEmbeddingKey(db: pg.Pool, env: NodeJS.ProcessEnv) {
  const context = embeddingContext(env);
  return async (tx?: pg.PoolClient) => {
    const {
      rows: [row],
    } = await (tx ?? db).query(
      'SELECT sealed_key FROM embedding_secret WHERE singleton AND model=$1',
      [context],
    );
    if (!row) return env.CIBO_EMBED_API_KEY;
    const key = openSecret(env, context, row.sealed_key);
    if (typeof key !== 'string')
      throw Error('Invalid stored embedding credential');
    return key;
  };
}
export function embeddingKeyAdmin(db: pg.Pool, env: NodeJS.ProcessEnv) {
  const router = Router(),
    model = env.CIBO_EMBED_MODEL,
    dimensions = Number(env.CIBO_EMBED_DIMENSIONS || 1536);
  const context = embeddingContext(env);
  router.get('/', async (_req, res) => {
    const { rowCount } = await db.query(
      'SELECT 1 FROM embedding_secret WHERE singleton AND model=$1',
      [context],
    );
    res.json({
      model: model ?? null,
      dimensions,
      provider: new URL(
        env.CIBO_EMBED_URL || 'https://api.openai.com/v1/embeddings',
      ).hostname,
      configured: Boolean(rowCount || env.CIBO_EMBED_API_KEY),
      editable: model === 'text-embedding-3-small' && dimensions === 1536,
    });
  });
  router.post('/', async (req, res) => {
    requireMasterKey(env);
    if((await db.query("SELECT 1 FROM model_setting WHERE kind='embedding'")).rowCount)
      throw new HttpError(409,'AI 모델 설정에서 임베딩 키를 변경하세요.');
    const key = req.body?.key;
    if (model !== 'text-embedding-3-small' || dimensions !== 1536)
      throw new HttpError(409, '서버의 임베딩 모델과 차원을 확인하세요.');
    if (typeof key !== 'string' || !key.trim() || key.length > 2048)
      throw new HttpError(400, 'API 키를 입력하세요.');
    try {
      await embeddingProvider({ ...env, CIBO_EMBED_API_KEY: key })!.embed([
        'Cibo Drive connection test',
      ]);
    } catch {
      throw new HttpError(
        422,
        '임베딩 키 검증에 실패했습니다. 기존 설정을 유지합니다.',
      );
    }
    await db.query(
      `INSERT INTO embedding_secret(singleton,model,sealed_key) VALUES(true,$1,$2)
      ON CONFLICT(singleton) DO UPDATE SET model=EXCLUDED.model,sealed_key=EXCLUDED.sealed_key`,
      [context, sealSecret(env, context, key)],
    );
    res.sendStatus(204);
  });
  return router;
}
