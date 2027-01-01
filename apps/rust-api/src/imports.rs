use super::*;
use cloud_auth::{bad, denied};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Browse {
    provider: String,
    id: Uuid,
    directory: String,
    page: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    provider: String,
    id: Uuid,
    parent: Uuid,
    path: String,
    version: String,
    size: Option<u64>,
}
fn valid(path: &str) -> Result<()> {
    if path.encode_utf16().count() > 2048
        || path
            .split('/')
            .any(|s| s.is_empty() || s.contains('%') || dav::decode(s).is_err())
    {
        return Err(bad());
    }
    Ok(())
}
async fn editor(app: &App, h: &HeaderMap) -> Result<Actor> {
    let mut a = actor(app, h, false).await?;
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND team_role_cd IN ('admin','editor') FOR SHARE").bind(a.uid).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    Ok(a)
}
async fn list(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let mut a = editor(&app, &h).await?;
    let q: Browse = serde_json::from_value(v).map_err(|_| bad())?;
    if !(1..=10000).contains(&q.page) {
        return Err(bad());
    }
    if !q.directory.is_empty() {
        valid(&q.directory)?;
    }
    match q.provider.as_str() {
        "gitlab" => {
            let mut params = json!({"bindingId":q.id,"kind":"tree","page":q.page});
            if !q.directory.is_empty() {
                params["path"] = json!(q.directory)
            }
            let tree = gitlab::read(&app, &mut a, &params, false).await?;
            let mut items = Vec::new();
            for row in tree["items"].as_array().ok_or_else(bad)? {
                if !matches!(row["type"].as_str(), Some("tree" | "blob")) {
                    continue;
                }
                let mut item = json!({"path":row["path"],"folder":row["type"]=="tree","size":null});
                if let Some(version) = row.get("id") {
                    item["version"] = version.clone()
                }
                items.push(item);
            }
            Ok(Json(json!({"items":items,"nextPage":tree["nextPage"]})))
        }
        "svn" => {
            let mut user = management::member(&app, &h, false).await?;
            if user.uid != a.uid {
                return Err(denied());
            }
            Ok(Json(
                dav::import_list(&app, &mut user, q.id, &q.directory).await?,
            ))
        }
        _ => Err(bad()),
    }
}
async fn file(State(app): State<App>, mut h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    static SLOTS: Semaphore = Semaphore::const_new(2);
    let mut a = editor(&app, &h).await?;
    if v.get("size").is_none() {
        return Err(bad());
    }
    let q: Selection = serde_json::from_value(v).map_err(|_| bad())?;
    valid(&q.path)?;
    let name = q.path.rsplit('/').next().ok_or_else(bad)?.to_owned();
    if q.version.is_empty() || q.version.len() > 2048 {
        return Err(bad());
    }
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    sqlx::query("SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND s3_objt_key IS NULL AND del_grp_idntfr IS NULL AND storage_id=1 AND drive_root_allowed($3,$2,storage_id,'create')").bind(q.parent).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
    let mut user = management::member(&app, &h, false).await?;
    if user.uid != a.uid || user.space != Some(a.space) {
        return Err(denied());
    }
    let (response, expected) = match q.provider.as_str() {
        "gitlab" => {
            if !matches!(q.version.len(), 40 | 64)
                || !q
                    .version
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return Err(bad());
            }
            (
                gitlab::original(&app, &mut a, q.id, &q.path).await?,
                files::Expected::Blob(q.version),
            )
        }
        "svn" => {
            let n = q.size.ok_or_else(bad)?;
            (
                dav::original(&app, &mut user, q.id, &q.path, &q.version).await?,
                files::Expected::Size(n),
            )
        }
        _ => return Err(bad()),
    };
    h.insert("content-type", "application/octet-stream".parse().unwrap());
    h.remove("content-length");
    files::ingest(
        app,
        h,
        files::Upload {
            parent: q.parent,
            name,
        },
        Body::from_stream(response.bytes_stream()),
        Some(expected),
    )
    .await
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/repository-import/list", post(list))
        .route("/api/repository-import/file", post(file))
}
