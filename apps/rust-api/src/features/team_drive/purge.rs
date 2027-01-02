use crate::features::team_drive::repo;
use crate::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, denied};
use ring::hmac;
use std::{collections::HashSet, path::PathBuf, sync::OnceLock};

fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn archive(s: &str) -> bool {
    s.strip_prefix("cibo-")
        .and_then(|s| s.strip_suffix("Z.tar.gz.age"))
        .is_some_and(|s| {
            s.len() == 15
                && s.bytes().enumerate().all(|(i, c)| {
                    if i == 8 {
                        c == b'T'
                    } else {
                        c.is_ascii_digit()
                    }
                })
        })
}
async fn coverage(files: &[Value], versions: &[Value]) -> Result<Value> {
    let mut keys = HashSet::new();
    let (mut archives, mut unknown) = (0, 0);
    if let Some(dir) = env::var("CIBO_BACKUP_SETTINGS_DIR")
        .ok()
        .filter(|s| s.starts_with('/') && s.len() > 1)
    {
        let dir = PathBuf::from(dir).join("status");
        let inventory = backup::read(dir.join("archives.json")).await?;
        for name in inventory["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["name"].as_str())
            .filter(|s| archive(s))
        {
            let idx = backup::read(dir.join(format!("coverage/{name}.json"))).await?;
            if idx.is_null() {
                unknown += 1;
                continue;
            }
            archives += 1;
            for v in idx.as_array().ok_or_else(conflict)? {
                keys.insert(if let Some(key) = v.as_str() {
                    (1, key.to_owned())
                } else {
                    (
                        v["storageId"].as_i64().ok_or_else(conflict)?,
                        v["key"].as_str().ok_or_else(conflict)?.to_owned(),
                    )
                });
            }
        }
    }
    let count = |rows: &[Value]| {
        rows.iter()
            .filter(|v| {
                keys.contains(&(
                    v["storage_id"].as_i64().unwrap_or_default(),
                    v["key"].as_str().unwrap_or_default().to_owned(),
                ))
            })
            .count()
    };
    Ok(
        json!({"archives":archives,"unknown":unknown,"currentIncluded":count(files),"versionsIncluded":count(versions)}),
    )
}
async fn handle(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let id = match v["scope"].as_str() {
        Some("all") if v.get("id").is_none() => None,
        Some("selected") => {
            Some(Uuid::try_parse(v["id"].as_str().ok_or_else(bad)?).map_err(|_| bad())?)
        }
        _ => return Err(bad()),
    };
    let tx = &mut *a.tx;
    repo::lock_purge(tx, a.space).await?;
    repo::verify_purge(tx, a.uid, a.space)
        .await?
        .ok_or_else(denied)?;
    let entries: Vec<Value> = repo::purge_entry()
        .bind(a.space)
        .bind(id)
        .bind(a.uid)
        .fetch_all(&mut *tx)
        .await?;
    if entries.is_empty() {
        return Err(conflict());
    }
    if entries.iter().any(|e| e["allowed"] != true) {
        return Err(denied());
    }
    let ids = entries
        .iter()
        .map(|e| serde_json::from_value::<Uuid>(e["id"].clone()).map_err(|_| conflict()))
        .collect::<Result<Vec<_>>>()?;
    if repo::lock_purge_entry()
        .bind(&ids)
        .fetch_optional(&mut *tx)
        .await?
        .is_some()
    {
        return Err(conflict());
    }
    let versions: Vec<Value> = repo::storage_usage()
        .bind(&ids)
        .bind(a.space)
        .fetch_all(&mut *tx)
        .await?;
    if versions.iter().any(|e| e["owned"] != true) {
        return Err(Error(Code::NOT_FOUND));
    }
    let files: Vec<_> = entries
        .iter()
        .filter(|e| !e["key"].is_null())
        .cloned()
        .collect();
    let coverage = coverage(&files, &versions).await?;
    let path = if let Some(id) = id {
        Some(repo::ancestors(tx, a.space, id).await?)
    } else {
        None
    };
    let links: Vec<Uuid> = repo::purge_policy()
        .bind(a.space)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
    static SECRET: OnceLock<hmac::Key> = OnceLock::new();
    let secret =
        SECRET.get_or_init(|| hmac::Key::new(hmac::HMAC_SHA256, &rand::random::<[u8; 32]>()));
    let state = json!([a.uid, a.space, v["scope"], id, path, entries, links, versions, coverage])
        .to_string();
    let tag = hmac::sign(secret, state.as_bytes());
    let token: String = tag.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let objects = files.iter().chain(&versions);
    if route.as_str().ends_with("/preview") {
        let bytes: u64 = objects.clone().filter_map(|e| e["size"].as_u64()).sum();
        let unknown = objects.filter(|e| e["size"].is_null()).count();
        return Ok(Json(
            json!({"svnConnections":links.len(),"path":path,"folders":entries.len()-files.len(),"files":files.len(),"versions":versions.len(),"bytes":bytes,"unknownSizes":unknown,"coverage":coverage,"token":token}),
        ));
    }
    if v["token"] != token {
        return Err(conflict());
    }
    let queued = files.len() + versions.len();
    let objects = Value::Array(objects.cloned().collect());
    repo::queue_delete().bind(objects).execute(&mut *tx).await?;
    repo::purge_versions().bind(&ids).execute(&mut *tx).await?;
    repo::log_purge()
        .bind(a.uid)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    repo::purge_file()
        .bind(a.space)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"queued":queued})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/trash/purge/preview", post(handle))
        .route("/api/trash/purge/confirm", post(handle))
}
