use crate::features::mcp::repo;
use crate::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, denied};
use management::{member, Account};

async fn admin(app: &Server, h: &HeaderMap) -> Result<(Account, i32)> {
    let a = member(app, h, true).await?;
    let space = a.space.ok_or_else(denied)?;
    Ok((a, space))
}

async fn stats(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let (mut a, s) = admin(&app, &h).await?;
    let totals = repo::usage(&mut a, s, false).await?;
    let daily = repo::usage(&mut a, s, true).await?;
    Ok(Json(json!({"usage":totals,"daily":daily})))
}
#[derive(Deserialize)]
struct Options {
    root: Option<Uuid>,
    status: Option<String>,
    view: Option<String>,
    offset: Option<i32>,
    limit: Option<i32>,
}
async fn list(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Query(q): Query<Options>,
) -> Result<Json<Value>> {
    let team = route.as_str() == "/api/team/indexing";
    let mut a = if team {
        let role = actor(&app, &h, false).await?;
        Account {
            uid: role.uid,
            space: Some(role.space),
            tx: role.tx,
        }
    } else {
        member(&app, &h, true).await?
    };
    let space = a.space.ok_or_else(denied)?;
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(50);
    let filters = q
        .status
        .map(|s| s.split(',').map(str::to_owned).collect::<Vec<_>>());
    if !(0..=2147483597).contains(&offset)
        || !matches!(limit, 20 | 50 | 100)
        || filters.as_ref().is_some_and(|f| {
            f.len() > 15
                || f.iter().any(|s| {
                    !matches!(
                        s.as_str(),
                        "ready"
                            | "pending"
                            | "extracting"
                            | "splitting"
                            | "model_changed"
                            | "failed"
                            | "extraction_failed"
                            | "empty"
                            | "missing"
                            | "disabled"
                            | "unindexed"
                            | "ocr"
                            | "hwp"
                            | "archive"
                            | "encrypted"
                    )
                })
        })
    {
        return Err(bad());
    }
    let model = rag::enabled().then(rag::model_id);
    let mut v: Value = repo::catalog_entries()
        .bind(space)
        .bind(&model)
        .bind(offset)
        .bind(q.root)
        .bind(if team { Some(cookie(&h)?) } else { None })
        .bind(limit + 1)
        .bind(filters)
        .fetch_one(&mut *a.tx)
        .await?;
    if v["allowed"] != true {
        return Err(denied());
    }
    if v["root_exists"] != true {
        return Err(Error(Code::NOT_FOUND));
    }
    let rows = v["entries"].as_array_mut().ok_or_else(bad)?;
    let next = (rows.len() > limit as usize).then_some(offset as i64 + limit as i64);
    rows.truncate(limit as usize);
    let mut result = json!({"enabled":model.is_some(),"currentModel":model,"roots":v["roots"],"totals":v["totals"],"entries":v["entries"],"nextOffset":next});
    if !team && q.view.as_deref() != Some("index") {
        result["usage"] = json!(repo::usage(&mut a, space, false).await?);
        result["isbnEnrichment"] = json!(repo::isbn_enabled(&mut a.tx).await?);
    }
    Ok(Json(result))
}
async fn isbn(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let (mut a, _) = admin(&app, &h).await?;
    let enabled = v["enabled"]
        .as_bool()
        .filter(|_| v.as_object().is_some_and(|m| m.len() == 1))
        .ok_or_else(bad)?;
    repo::set_isbn().bind(enabled).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Json(v))
}
async fn retry(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let (mut a, s) = admin(&app, &h).await?;
    let (update,cond)=match v["stage"].as_str(){
 Some("extraction")=>("prcs_stts_cd='processing',fail_rsn=NULL","t.prcs_stts_cd='failed' AND coalesce(t.fail_rsn,'') NOT IN ('암호화된 문서입니다.','암호화된 PDF입니다.')"),
 Some("index") if rag::enabled()=>("idx_stts_cd='pending',idx_fail_rsn=NULL","t.idx_stts_cd='failed'"),
 Some("index")=>return Err(Error(Code::SERVICE_UNAVAILABLE)),
 _=>return Err(bad())};
    let count = repo::retry_job(&mut a, update, cond, id, s)
        .await?
        .rows_affected();
    if count != 1 {
        return Err(Error(Code::CONFLICT));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/admin/catalog/bibliography-candidates",
            get(bibliography),
        )
        .route("/api/admin/catalog/reprocess", get(status).post(refresh))
        .route("/api/admin/indexing/reprocess", post(batch))
        .route("/api/admin/indexing", get(list))
        .route("/api/team/indexing", get(list))
        .route("/api/admin/indexing/usage", get(stats))
        .route("/api/admin/indexing/isbn-enrichment", post(isbn))
        .route("/api/admin/indexing/{id}/retry", post(retry))
}

async fn catalog(app: &Server, h: &HeaderMap) -> Result<Actor> {
    let mut a = actor(app, h, false).await?;
    if !repo::catalog_access(&mut a.tx, a.uid).await? {
        return Err(denied());
    }
    Ok(a)
}
#[derive(Deserialize)]
struct Format {
    format: String,
    limit: Option<i32>,
}
async fn bibliography(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Format>,
) -> Result<Json<Value>> {
    let mut a = catalog(&app, &h).await?;
    let limit = q.limit.unwrap_or(5);
    if !matches!(q.format.as_str(), "epub" | "pdf") || !(1..=30).contains(&limit) {
        return Err(bad());
    }
    let candidates: Vec<Value> = repo::bibliography()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(q.format)
        .bind(limit)
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(Json(json!({"candidates":candidates})))
}
fn validate(mut ids: Vec<Uuid>) -> Result<Vec<Uuid>> {
    if !(1..=30).contains(&ids.len()) {
        return Err(bad());
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}
#[derive(Deserialize)]
struct Status {
    ids: String,
}
async fn status(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Status>,
) -> Result<Json<Value>> {
    let mut a = catalog(&app, &h).await?;
    let ids = validate(
        q.ids
            .split(',')
            .map(|s| s.parse().map_err(|_| bad()))
            .collect::<Result<Vec<Uuid>>>()?,
    )?;
    let (pending, failed, completed): (i64, i64, i64) = repo::catalog_status()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(&ids)
        .fetch_one(&mut *a.tx)
        .await?;
    Ok(Json(
        json!({"pending":pending,"failed":failed,"completed":completed,"unavailable":ids.len() as i64-pending-failed-completed}),
    ))
}
async fn refresh(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    let mut a = catalog(&app, &h).await?;
    let ids = validate(serde_json::from_value(v["fileIds"].clone()).map_err(|_| bad())?)?;
    let rows: Vec<(Uuid, bool, bool)> = repo::refresh_candidates()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(&ids)
        .fetch_all(&mut *a.tx)
        .await?;
    if rows.len() != ids.len() {
        return Err(Error(Code::NOT_FOUND));
    }
    let mut queued = vec![];
    let mut unavailable = vec![];
    for (id, write, ready) in rows {
        if !write {
            return Err(denied());
        }
        if ready {
            queued.push(id)
        } else {
            unavailable.push(id)
        }
    }
    repo::refresh_document()
        .bind(&queued)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok((
        Code::ACCEPTED,
        Json(json!({"queued":queued,"unavailable":unavailable})),
    )
        .into_response())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    items: Vec<Item>,
    root: Option<Uuid>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: Uuid,
    revision: i32,
    status: String,
}
async fn batch(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let (mut a, s) = admin(&app, &h).await?;
    let b: Batch = serde_json::from_value(v.clone()).map_err(|_| bad())?;
    let mut unique = std::collections::HashSet::new();
    if !(1..=500).contains(&b.items.len())
        || b.items.iter().any(|i| {
            !unique.insert(i.id)
                || i.revision < 0
                || !matches!(
                    i.status.as_str(),
                    "extraction_failed" | "failed" | "unindexed"
                )
        })
    {
        return Err(bad());
    }
    repo::lock_space().bind(s).fetch_one(&mut *a.tx).await?;
    let queued: i64 = repo::batch_candidates()
        .bind(s)
        .bind(b.root)
        .bind(&v["items"])
        .bind(rag::enabled())
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(
        json!({"queued":queued,"skipped":b.items.len() as i64-queued}),
    ))
}
