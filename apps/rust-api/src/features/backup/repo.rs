use crate::*;

pub(super) async fn lock_settings(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SELECT pg_advisory_xact_lock(73041,477)")
        .execute(db)
        .await
}

pub(super) async fn current_time(db: &mut sqlx::PgConnection) -> sqlx::Result<String> {
    sqlx::query_scalar(
        "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(db)
    .await
}
use std::path::PathBuf;
use tokio::fs;
pub(crate) async fn read(path: PathBuf) -> Result<Value> {
    match fs::read(path).await {
        Ok(buf) => serde_json::from_slice(&buf).map_err(|_| Error(Code::INTERNAL_SERVER_ERROR)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.into()),
    }
}
pub(super) async fn queue(path: PathBuf) -> Result<()> {
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .await
    {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.into()),
    }
}
