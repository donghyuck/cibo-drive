use crate::platform::statements::{Scalar, Statement};
use crate::*;

pub(super) async fn limit_identity(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(db)
        .await
}

pub(super) fn identity<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/comparison-targets.sql"))
}

pub(super) fn secret<'q>() -> Scalar<'q, String> {
    sqlx::query_scalar("SELECT sealed_key FROM embedding_secret WHERE singleton AND model=$1")
}

pub(super) fn profile<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar("SELECT to_jsonb(m) FROM model_setting m WHERE kind=$1")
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

pub(super) fn save_key<'q>() -> Statement<'q> {
    sqlx::query(
        "INSERT INTO embedding_secret(singleton,model,sealed_key) VALUES(true,$1,$2)
       ON CONFLICT(singleton) DO UPDATE SET model=EXCLUDED.model,sealed_key=EXCLUDED.sealed_key",
    )
}

pub(super) fn save_model<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO model_setting(kind,revision,endpoint,enabled,model,dimensions,input_rate,output_rate,sealed_key)
        VALUES($1,1,$2,$3,$4,$5,$6::float8,$7::float8,$8)
        ON CONFLICT(kind) DO UPDATE SET revision=model_setting.revision+1,enabled=EXCLUDED.enabled,model=EXCLUDED.model,
        dimensions=EXCLUDED.dimensions,input_rate=EXCLUDED.input_rate,output_rate=EXCLUDED.output_rate,sealed_key=EXCLUDED.sealed_key
        WHERE model_setting.revision=$9 AND model_setting.endpoint=EXCLUDED.endpoint")
}

pub(super) async fn limit_search(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(db)
        .await
}

pub(super) fn passages<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/rag.sql")
    ))
}
