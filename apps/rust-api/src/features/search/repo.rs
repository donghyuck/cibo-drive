use crate::platform::statements::Params;
use crate::*;

pub(super) async fn limit_identity(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(db)
        .await
}

pub(super) async fn identity(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("sql/comparison-targets.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn secret(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar_with(
        "SELECT sealed_key FROM embedding_secret WHERE singleton AND model=$1",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn profile(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar_with(
        "SELECT to_jsonb(m) FROM model_setting m WHERE kind=$1",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn isbn_enabled(db: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT enabled FROM catalog_isbn_setting WHERE singleton")
        .fetch_one(db)
        .await
}

pub(super) async fn lock_models(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("LOCK TABLE model_setting IN SHARE ROW EXCLUSIVE MODE")
        .execute(db)
        .await
}

pub(super) async fn has_model(db: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT FROM model_setting WHERE kind='embedding')")
        .fetch_one(db)
        .await
}

pub(super) async fn save_key(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "INSERT INTO embedding_secret(singleton,model,sealed_key) VALUES(true,$1,$2)
       ON CONFLICT(singleton) DO UPDATE SET model=EXCLUDED.model,sealed_key=EXCLUDED.sealed_key",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn save_model(
    db: &mut sqlx::PgConnection,
    params: Params<9>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO model_setting(kind,revision,endpoint,enabled,model,dimensions,input_rate,output_rate,sealed_key)
        VALUES($1,1,$2,$3,$4,$5,$6::float8,$7::float8,$8)
        ON CONFLICT(kind) DO UPDATE SET revision=model_setting.revision+1,enabled=EXCLUDED.enabled,model=EXCLUDED.model,
        dimensions=EXCLUDED.dimensions,input_rate=EXCLUDED.input_rate,output_rate=EXCLUDED.output_rate,sealed_key=EXCLUDED.sealed_key
        WHERE model_setting.revision=$9 AND model_setting.endpoint=EXCLUDED.endpoint",params.0)
        .execute(db)
        .await
}

pub(super) async fn limit_search(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(db)
        .await
}

pub(super) async fn passages(
    db: &mut sqlx::PgConnection,
    params: Params<18>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            include_str!("sql/rag.sql")
        ),
        params.0,
    )
    .fetch_all(db)
    .await
}
