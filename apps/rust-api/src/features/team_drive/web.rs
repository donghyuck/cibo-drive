use crate::features::team_drive::repo;
use crate::*;
use records::{mail, projects, text, versions};

pub fn reads() -> Router<App> {
    Router::new()
        .route("/api/keywords", get(keywords))
        .route("/api/upload-policy", get(policy))
        .route("/api/document-types", get(types))
        .route("/api/storage-roots", get(roots))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/keywords", get(keywords))
        .route("/api/upload-policy", get(policy))
        .route("/api/files/{id}/versions", get(history))
        .route("/api/files/{id}/versions/restore", post(files::restore))
        .route("/api/files/{id}/text", get(read))
        .route("/api/document-types", get(types))
        .route("/api/personal-mail", get(accounts).post(mailbox::register))
        .route("/api/personal-drives", get(drives))
        .route("/api/personal-drives/auth-notices", get(notices))
        .route("/api/gitlab", get(git))
        .route("/api/storage-roots", get(roots))
}
async fn history(
    State(app): State<App>,
    h: HeaderMap,
    Path(file): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(versions(&mut a, file, false).await?))
}
#[derive(Deserialize)]
struct Offset {
    #[serde(default)]
    offset: i64,
}
async fn read(
    State(app): State<App>,
    h: HeaderMap,
    Path(file): Path<Uuid>,
    Query(q): Query<Offset>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let v = text(&mut a, file, &json!({"offset":q.offset}), false).await?;
    Ok((
        if v["status"] == "processing" {
            Code::ACCEPTED
        } else {
            Code::OK
        },
        Json(v),
    )
        .into_response())
}
async fn types(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = management::catalog_user(&app, &h).await?;
    Ok(Json(repo::types(&mut a.tx, a.uid).await?))
}
pub fn configured() -> bool {
    env::var("CIBO_STORAGE_MASTER_KEY")
        .is_ok_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}
async fn accounts(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut v = mail(&mut a, false).await?;
    v["configured"] = json!(configured());
    Ok(Json(v))
}
async fn connections(a: &mut management::Account) -> Result<Vec<Value>> {
    Ok(repo::connections(&mut a.tx, a.uid).await?)
}
async fn drives(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let providers = ["onedrive", "google", "mybox"]
        .map(|id| json!({"id":id,"configured":cloud_auth::enabled(id)}));
    let mut items = connections(&mut a).await?;
    let credentials: Vec<(Uuid, String)> = repo::drives(&mut a.tx, a.uid).await?;
    for (id, sealed) in credentials {
        let aad = cloud_auth::context(cloud_auth::MS, a.uid, id);
        if let Ok(raw) = cloud_auth::open(&aad, &sealed) {
            if let Ok(t) = serde_json::from_str::<Value>(&raw) {
                if let Some(v) = items.iter_mut().find(|v| v["id"] == id.to_string()) {
                    v["writeAccess"] =
                        json!(t.get("scope").is_none() || cloud_auth::writable(cloud_auth::MS, &t));
                }
            }
        }
    }
    a.tx.commit().await?;
    let mut account = management::member(&app, &h, false).await?;
    items.extend(mybox::list(&mut account).await?);
    Ok(Json(json!({"providers":providers,"connections":items})))
}
async fn notices(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = management::member(&app, &h, false).await?;
    Ok(Json(connections(&mut a).await?.into_iter().filter(|d|d["auth"]["state"]!="ok")
      .map(|d|json!({"id":d["id"],"provider":d["provider"],"rootName":d["rootName"],"auth":d["auth"]})).collect()))
}
async fn git(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let accounts: Vec<Value> = repo::git(&mut a.tx, a.uid).await?;
    let labels: Vec<Value> = repo::labels(&mut a.tx, a.space).await?;
    Ok(Json(
        json!({"accounts":accounts,"labels":labels,"projects":projects(&mut a,false).await?,"configured":configured(),"hasTeam":true,"origins":repositories::origins("GITLAB")}),
    ))
}
async fn roots(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(root_list(&mut a).await?))
}
pub async fn root_list(a: &mut Actor) -> Result<Vec<Value>> {
    Ok(repo::roots(&mut a.tx, a.space, a.uid).await?)
}

async fn policy(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(repo::policy(&mut a.tx, a.space).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeywordQuery {
    topics: Option<String>,
    folder_id: Option<Uuid>,
}
async fn keywords(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<KeywordQuery>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    if let Some(folder) = q.folder_id {
        repo::verify_keywords()
            .bind(a.space)
            .bind(a.uid)
            .bind(false)
            .bind(folder)
            .fetch_one(&mut *a.tx)
            .await?;
    }

    let terms: Vec<Value> = repo::keywords(q.topics.as_deref() == Some("1"))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(q.folder_id)
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(([("cache-control", "private, no-store")], Json(terms)).into_response())
}
