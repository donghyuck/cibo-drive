import type pg from 'pg';
export type UsageScope = { space: number; purpose: 'index' | 'web' | 'mcp' };
export type ModelPurpose = UsageScope['purpose'] | 'topic_generation' | 'topic_verification';
export type Usage = {
  space: number;
  purpose: ModelPurpose;
  provider: string;
  model: string;
  dimensions: number;
  tokens: number | null;
  rate: number | null;
};

export async function recordUsage(db: pg.Pool | pg.PoolClient, u: Usage) {
  await db.query(
    `WITH lifetime AS (INSERT INTO embed_use_stats(doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd,
    request_cnt,token_cnt,unknown_token_cnt,priced_request_cnt,cost_usd)
    VALUES ($1,$2,$3,$4,$5,1,coalesce($6::bigint,0),($6::bigint IS NULL)::int,
      ($6::bigint IS NOT NULL AND $7::numeric IS NOT NULL)::int,coalesce($6::numeric*$7::numeric/1000000,0))
    ON CONFLICT (doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd) DO UPDATE SET
      request_cnt=embed_use_stats.request_cnt+1, token_cnt=embed_use_stats.token_cnt+excluded.token_cnt,
      unknown_token_cnt=embed_use_stats.unknown_token_cnt+excluded.unknown_token_cnt,
      priced_request_cnt=embed_use_stats.priced_request_cnt+excluded.priced_request_cnt,
      cost_usd=embed_use_stats.cost_usd+excluded.cost_usd,last_use_dt=now()
     RETURNING doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd)
     INSERT INTO embed_daily_usage AS daily(doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd,
       usage_day,request_cnt,token_cnt,unknown_token_cnt,priced_request_cnt,cost_usd)
     SELECT doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd,
       (now() AT TIME ZONE 'Asia/Seoul')::date,1,coalesce($6::bigint,0),($6::bigint IS NULL)::int,
       ($6::bigint IS NOT NULL AND $7::numeric IS NOT NULL)::int,coalesce($6::numeric*$7::numeric/1000000,0)
     FROM lifetime
     ON CONFLICT(doc_space_idntfr,usage_day,provider_nm,mdl_nm,dimension_cnt,usage_type_cd)
     DO UPDATE SET request_cnt=daily.request_cnt+1,token_cnt=daily.token_cnt+excluded.token_cnt,
       unknown_token_cnt=daily.unknown_token_cnt+excluded.unknown_token_cnt,
       priced_request_cnt=daily.priced_request_cnt+excluded.priced_request_cnt,
       cost_usd=daily.cost_usd+excluded.cost_usd,last_use_dt=now()`,
    [u.space, u.provider, u.model, u.dimensions, u.purpose, u.tokens, u.rate],
  );
}

export async function usageSummary(db: pg.Pool, space: number) {
  return (
    await db.query(
      `SELECT provider_nm provider,mdl_nm model,dimension_cnt dimensions,usage_type_cd purpose,
    request_cnt requests,token_cnt tokens,unknown_token_cnt unknown,priced_request_cnt priced,cost_usd usd,
    first_use_dt since FROM embed_use_stats WHERE doc_space_idntfr=$1
    ORDER BY provider_nm,mdl_nm,dimension_cnt,usage_type_cd`,
      [space],
    )
  ).rows;
}

export async function dailyUsage(db: pg.Pool, space: number) {
  return (await db.query(
    `SELECT (now() AT TIME ZONE 'Asia/Seoul')::date-usage_day AS age,
      usage_day::text AS day,provider_nm provider,mdl_nm model,dimension_cnt dimensions,usage_type_cd purpose,
      request_cnt requests,token_cnt tokens,unknown_token_cnt unknown,priced_request_cnt priced,cost_usd usd
     FROM embed_daily_usage WHERE doc_space_idntfr=$1
       AND usage_day BETWEEN (now() AT TIME ZONE 'Asia/Seoul')::date-29 AND (now() AT TIME ZONE 'Asia/Seoul')::date
     ORDER BY usage_day`,[space])).rows;
}
