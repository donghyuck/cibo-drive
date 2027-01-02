use super::repo;
use crate::*;
use cloud_auth::bad;
use std::path::PathBuf;
pub(super) async fn policy(a: &mut management::Account, v: Value, old: Value) -> Result<Value> {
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
        json!(repo::current_time(&mut a.tx).await?)
    };
    let value = json!({"enabled":v["enabled"],"frequency":v["frequency"],"weekday":v["weekday"],"time":time,"retentionDays":days,"changedAt":changed});
    Ok(value)
}

pub(super) async fn deletion(v: &Value, inventory: PathBuf) -> Result<String> {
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
    if !repo::read(inventory).await?["files"]
        .as_array()
        .is_some_and(|files| files.iter().any(|f| f["name"] == name))
    {
        return Err(Error(Code::NOT_FOUND));
    }
    Ok(name.to_owned())
}
