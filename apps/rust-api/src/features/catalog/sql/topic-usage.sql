WITH lifetime AS (INSERT INTO embed_use_stats(doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd,
    request_cnt,token_cnt,unknown_token_cnt,priced_request_cnt,cost_usd)
    VALUES ($1,$2,$3,$4,$5,1,coalesce($6::bigint,0),($6::bigint IS NULL)::int,
      ($6::bigint IS NOT NULL AND $7::float8::numeric IS NOT NULL)::int,coalesce($6::bigint::numeric*$7::float8::numeric/1000000,0))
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
       ($6::bigint IS NOT NULL AND $7::float8::numeric IS NOT NULL)::int,coalesce($6::bigint::numeric*$7::float8::numeric/1000000,0)
     FROM lifetime
     ON CONFLICT(doc_space_idntfr,usage_day,provider_nm,mdl_nm,dimension_cnt,usage_type_cd)
     DO UPDATE SET request_cnt=daily.request_cnt+1,token_cnt=daily.token_cnt+excluded.token_cnt,
       unknown_token_cnt=daily.unknown_token_cnt+excluded.unknown_token_cnt,
       priced_request_cnt=daily.priced_request_cnt+excluded.priced_request_cnt,
       cost_usd=daily.cost_usd+excluded.cost_usd,last_use_dt=now()
