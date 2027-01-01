use super::*;
use axum::{extract::MatchedPath, http::Method};
use cloud_auth::bad;
use std::path::PathBuf;
use tokio::fs;

pub(super) async fn read(path: PathBuf) -> Result<Value> {
    match fs::read(path).await {
        Ok(buf) => serde_json::from_slice(&buf).map_err(|_| Error(Code::INTERNAL_SERVER_ERROR)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.into()),
    }
}
async fn queue(path: PathBuf) -> Result<()> {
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
pub(super) async fn handle(
    State(app): State<App>,
    headers: HeaderMap,
    route: MatchedPath,
    method: Method,
    data: axum::body::Bytes,
) -> Result<Response> {
    let mut a = management::member(&app, &headers, true).await?;
    let dir = env::var("CIBO_BACKUP_SETTINGS_DIR")
        .ok()
        .filter(|s| s.starts_with('/') && s.len() > 1)
        .map(PathBuf::from)
        .ok_or(Error(Code::SERVICE_UNAVAILABLE))?;
    let policy = dir.join("policy.json");
    let inventory = dir.join("status/archives.json");
    if method == Method::GET {
        let mut settings = read(policy).await?;
        if settings.is_null() {
            settings = json!({"enabled":false,"frequency":"daily","weekday":1,"time":"03:00"})
        }
        if settings.get("retentionDays").is_none() {
            settings["retentionDays"] = json!(14)
        }
        let files = read(inventory).await?;
        let latest = read(dir.join("status/latest.json")).await?;
        return Ok(
            Json(json!({"settings":settings,"archives":files,"status":latest})).into_response(),
        );
    }
    if route.as_str().ends_with("/run") {
        queue(dir.join("requested")).await?;
        return Ok(Code::NO_CONTENT.into_response());
    }
    let v: Value = serde_json::from_slice(&data).map_err(|_| bad())?;
    if route.as_str().ends_with("/delete") {
        let name = v["name"]
            .as_str()
            .filter(|s| v["confirmation"] == *s)
            .ok_or_else(bad)?;
        let stamp = name
            .strip_prefix("cibo-")
            .and_then(|s| s.strip_suffix("Z.tar.gz.age"))
            .ok_or_else(bad)?;
        if stamp.len() != 15
            || !stamp.bytes().enumerate().all(|(i, b)| {
                if i == 8 {
                    b == b'T'
                } else {
                    b.is_ascii_digit()
                }
            })
        {
            return Err(bad());
        }
        if !read(inventory).await?["files"]
            .as_array()
            .is_some_and(|files| files.iter().any(|f| f["name"] == name))
        {
            return Err(Error(Code::NOT_FOUND));
        }
        queue(dir.join(format!("delete-{name}"))).await?;
        return Ok((Code::ACCEPTED, Json(json!({"queued":true}))).into_response());
    }
    sqlx::query("SELECT pg_advisory_xact_lock(73041,477)")
        .execute(&mut *a.tx)
        .await?;
    let old = read(policy.clone()).await?;
    let days = v
        .get("retentionDays")
        .or_else(|| old.get("retentionDays"))
        .unwrap_or(&json!(14))
        .as_i64()
        .filter(|n| (1..=365).contains(n))
        .ok_or_else(bad)?;
    let time = v["time"].as_str().ok_or_else(bad)?;
    if !v["enabled"].is_boolean()
        || !matches!(v["frequency"].as_str(), Some("daily" | "weekly"))
        || !v["weekday"].as_i64().is_some_and(|n| (0..=6).contains(&n))
        || time.len() != 5
        || !time.bytes().enumerate().all(|(i, b)| {
            if i == 2 {
                b == b':'
            } else {
                b.is_ascii_digit()
            }
        })
        || &time[..2] > "23"
        || &time[3..] > "59"
    {
        return Err(bad());
    }
    let changed = if ["enabled", "frequency", "weekday", "time"]
        .iter()
        .all(|k| v[*k] == old[*k])
    {
        old["changedAt"].clone()
    } else {
        json!(
            sqlx::query_scalar::<_, String>(
                "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
            )
            .fetch_one(&mut *a.tx)
            .await?
        )
    };
    let value = json!({"enabled":v["enabled"],"frequency":v["frequency"],"weekday":v["weekday"],"time":time,"retentionDays":days,"changedAt":changed});
    let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
    std::io::Write::write_all(&mut temp, value.to_string().as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(policy).map_err(|e| e.error)?;
    Ok(Code::NO_CONTENT.into_response())
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/backup", get(handle).post(handle))
        .route("/api/admin/backup/run", post(handle))
        .route("/api/admin/backup/delete", post(handle))
}
