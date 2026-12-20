import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { HttpError } from './drive-db.js';
import { currentEmbeddingKey } from './embedding-key.js';
import { embeddingProvider } from './embeddings.js';
import { catalogTopicModel } from './catalog-topic-model.js';
import { recordUsage } from './embedding-usage.js';
import { requireMasterKey } from './storage-admin.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';
import type { Settings } from './drive.js';

const kinds = z.enum(['embedding', 'inference']);
type Kind = z.infer<typeof kinds>;
const rate = z.number().nonnegative().max(1e6).nullable();
const input = z
  .object({
    enabled: z.boolean(),
    revision: z.number().int().nonnegative(),
    model: z
      .string()
      .trim()
      .max(200)
      .regex(/^[^\s\x00-\x1f]*$/),
    dimensions: z.number().int().min(0).max(8192),
    inputRate: rate,
    outputRate: rate,
    key: z
      .string()
      .trim()
      .max(2048)
      .regex(/^[!-~]*$/)
      .optional(),
    confirmReindex: z.boolean().optional(),
  })
  .strict();

function endpoint(env: NodeJS.ProcessEnv, kind: Kind) {
  const url = new URL(
    kind === 'embedding'
      ? env.CIBO_EMBED_URL || 'https://api.openai.com/v1/embeddings'
      : env.CIBO_TOPIC_URL || 'https://api.openai.com/v1/chat/completions',
  );
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(
      url.protocol === 'https:' ||
      (env.NODE_ENV !== 'production' &&
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new HttpError(409, '서버의 모델 API 주소를 확인하세요.');
  return url.href;
}
const context = (kind: Kind, url: string) =>
  JSON.stringify(['model-setting', kind, url]);
const numberOrNull = (value?: string | null) =>
  value?.trim() && Number.isFinite(Number(value)) ? Number(value) : null;

async function profile(db: pg.Pool, env: NodeJS.ProcessEnv, kind: Kind) {
  const embed = kind === 'embedding';
  const {
    rows: [row],
  } = await db.query('SELECT * FROM model_setting WHERE kind=$1', [kind]);
  const url = endpoint(env, kind);
  if (row && row.endpoint !== url)
    throw new HttpError(
      409,
      '모델 서버 주소가 변경되었습니다. 서버 설정과 저장된 연결을 확인하세요.',
    );
  const model =
    row?.model ?? (embed ? env.CIBO_EMBED_MODEL : env.CIBO_TOPIC_MODEL) ?? '';
  const key = row?.sealed_key
    ? z.string().parse(openSecret(env, context(kind, url), row.sealed_key))
    : embed
      ? await currentEmbeddingKey(db, env)()
      : env.CIBO_TOPIC_API_KEY;
  const data = {
    revision: row?.revision ?? 0,
    enabled: row?.enabled ?? Boolean(model && (embed || env.CIBO_TOPIC_URL)),
    model,
    provider: new URL(url).host,
    configured: Boolean(key),
    dimensions: embed
      ? (row?.dimensions ?? Number(env.CIBO_EMBED_DIMENSIONS || 1536))
      : 0,
    inputRate: numberOrNull(
      row
        ? row.input_rate
        : embed
          ? env.CIBO_EMBED_USD_PER_MILLION
          : env.CIBO_TOPIC_INPUT_USD_PER_MILLION,
    ),
    outputRate: embed
      ? null
      : numberOrNull(
          row ? row.output_rate : env.CIBO_TOPIC_OUTPUT_USD_PER_MILLION,
        ),
  };
  return { data, key, url, sealed: row?.sealed_key ?? null };
}

function envFor(
  kind: Kind,
  url: string,
  value: z.infer<typeof input>,
  key?: string,
): NodeJS.ProcessEnv {
  return kind === 'embedding'
    ? {
        CIBO_EMBED_MODEL: value.model,
        CIBO_EMBED_URL: url,
        CIBO_EMBED_API_KEY: key,
        CIBO_EMBED_DIMENSIONS: String(value.dimensions),
        CIBO_EMBED_USD_PER_MILLION: value.inputRate?.toString(),
      }
    : {
        CIBO_TOPIC_MODEL: value.model,
        CIBO_TOPIC_URL: url,
        CIBO_TOPIC_API_KEY: key,
        CIBO_TOPIC_INPUT_USD_PER_MILLION: value.inputRate?.toString(),
        CIBO_TOPIC_OUTPUT_USD_PER_MILLION: value.outputRate?.toString(),
      };
}
export async function configuredEmbeddings(
  db: pg.Pool,
  env: NodeJS.ProcessEnv,
) {
  const { data, key, url, sealed } = await profile(db, env, 'embedding');
  if (!data.enabled) return;
  return embeddingProvider(
    envFor('embedding', url, data, key),
    (u) => recordUsage(db, u),
    sealed ? undefined : currentEmbeddingKey(db, env),
  );
}

export async function configuredInference(db: pg.Pool, env: NodeJS.ProcessEnv) {
  const { data, key, url } = await profile(db, env, 'inference');
  return data.enabled
    ? catalogTopicModel(envFor('inference', url, data, key))
    : undefined;
}

export function modelSettings(settings: Settings) {
  const { db, serverEnv: env = process.env } = settings;
  const router = Router();
  router.get('/', async (_req, res) => {
    const [embedding, inference, isbn] = await Promise.all([
      profile(db, env, 'embedding'),
      profile(db, env, 'inference'),
      db.query('SELECT enabled FROM catalog_isbn_setting WHERE singleton'),
    ]);
    res
      .set('Cache-Control', 'private, no-store')
      .json({
        embedding: embedding.data,
        inference: inference.data,
        isbnEnrichment: isbn.rows[0].enabled,
      });
  });
  router.post('/:kind', async (req, res) => {
    const k = kinds.safeParse(req.params.kind),
      body = input.safeParse(req.body);
    if (!k.success || !body.success)
      throw new HttpError(400, '모델 이름, 차원과 단가를 확인하세요.');
    const kind = k.data,
      v = body.data;
    const old = await profile(db, env, kind);
    const stale = () =>
      new HttpError(409, '설정이 변경되었습니다. 다시 열어 주세요.');
    if (v.revision !== old.data.revision) throw stale();
    if (!v.enabled)
      Object.assign(v, {
        model: old.data.model,
        dimensions: old.data.dimensions,
        inputRate: old.data.inputRate,
        outputRate: old.data.outputRate,
        key: undefined,
      });
    if (
      kind === 'embedding' &&
      v.enabled &&
      (old.data.model !== v.model || old.data.dimensions !== v.dimensions) &&
      !v.confirmReindex
    )
      throw new HttpError(409, '모든 팀의 문서 재색인을 확인하세요.');
    if (v.enabled) {
      if (
        !v.model ||
        (kind === 'embedding' ? v.dimensions < 1 : v.dimensions !== 0)
      )
        throw new HttpError(400, '모델 설정을 확인하세요.');
      if (v.key) requireMasterKey(env);
      const key = v.key || old.key;
      if (!key && new URL(old.url).hostname === 'api.openai.com')
        throw new HttpError(400, 'API 키를 입력하세요.');
      const config = envFor(kind, old.url, v, key);
      try {
        if (kind === 'embedding') {
          await embeddingProvider(config)!.embed([
            'Cibo Drive embedding connection test',
          ]);
        } else {
          const check = await catalogTopicModel(config)!(
            [1, 2].map((n) => ({
              segment: n,
              part: {
                unit: 'page' as const,
                start: n,
                end: n,
                text:
                  '문서의 주제를 분석하기 위한 연결 확인용 예시입니다. 실제 사용자 자료를 포함하지 않습니다. ' +
                  n,
              },
            })),
            false,
          );
          if (!check.usage.length || check.outcome === 'unavailable')
            throw Error('verification failed');
        }
      } catch {
        throw new HttpError(
          422,
          '모델 응답을 검증하지 못했습니다. 모델 이름, 키와 응답 형식을 확인하세요. 기존 설정은 유지됩니다.',
        );
      }
    }
    const sealed = v.key
      ? sealSecret(env, context(kind, old.url), v.key)
      : old.sealed;
    const result = await db.query(
      `INSERT INTO model_setting(kind,revision,endpoint,enabled,model,dimensions,input_rate,output_rate,sealed_key)
      VALUES($1,1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(kind) DO UPDATE SET revision=model_setting.revision+1,enabled=EXCLUDED.enabled,model=EXCLUDED.model,
      dimensions=EXCLUDED.dimensions,input_rate=EXCLUDED.input_rate,output_rate=EXCLUDED.output_rate,sealed_key=EXCLUDED.sealed_key
      WHERE model_setting.revision=$9`,
      [
        kind,
        old.url,
        v.enabled,
        v.model,
        v.dimensions,
        v.inputRate,
        v.outputRate,
        sealed,
        v.revision,
      ],
    );
    if (!result.rowCount) throw stale();
    if (kind === 'embedding')
      settings.embeddings = await configuredEmbeddings(db, env);
    res.json((await profile(db, env, kind)).data);
  });
  return router;
}
