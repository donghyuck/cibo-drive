use crate::features::labels::repo;
use crate::*;
use axum::{http::Method, routing::put};
use cloud_auth::{bad, denied};
use std::collections::{HashMap, HashSet};
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
async fn role(a: &mut Actor, write: bool) -> Result<String> {
    if write {
        repo::lock_space(&mut a.tx, a.space).await?;
    }
    let r: String = repo::role(&mut a.tx, a.uid, a.space).await?;
    if write && r == "viewer" {
        return Err(denied());
    }
    Ok(r)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    provider: String,
    item: Uuid,
}
async fn trail(a: &mut Actor, target: &Target) -> Result<Vec<Uuid>> {
    if target.provider != "team" {
        return Err(bad());
    }
    Ok(repo::ancestors()
        .bind(a.space)
        .bind(target.item)
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    id: Uuid,
    revision: i32,
    assigned: bool,
}
async fn read(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
) -> Result<Json<Value>> {
    context(app, h, t, None).await
}
async fn assign(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
    Json(c): Json<Change>,
) -> Result<Json<Value>> {
    context(app, h, t, Some(c)).await
}
async fn context(app: App, h: HeaderMap, t: Target, body: Option<Change>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let r = role(&mut a, body.is_some()).await?;
    let ids = trail(&mut a, &t).await?;
    if let Some(c) = body {
        if c.revision <= 0 {
            return Err(bad());
        }
        if repo::lock_label(&mut a.tx, a.space, c.id, c.revision)
            .await?
            .is_none()
        {
            return Err(conflict());
        }
        repo::assign_item(c.assigned)
            .bind(t.item)
            .bind(c.id)
            .bind(a.space)
            .execute(&mut *a.tx)
            .await?;
    }
    let svn: Option<(Uuid, String)> = repo::svn_policy()
        .bind(a.space)
        .bind(&ids)
        .fetch_optional(&mut *a.tx)
        .await?;
    let labels: Vec<Value> = repo::context()
        .bind(a.space)
        .bind(a.uid)
        .bind(&r)
        .bind(&ids)
        .bind(t.item)
        .bind(svn.as_ref().map(|s| s.0))
        .fetch_all(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(
        json!({"canAssign":r!="viewer","canCreate":r!="viewer","svn":svn.map(|(id,d)|json!({"folderId":id,"directory":d})),"labels":labels}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Label {
    name: String,
    aliases: Vec<String>,
    description: String,
    color: String,
    inherit: bool,
}
fn valid(s: &str, n: usize) -> bool {
    !s.chars().any(char::is_control) && s.encode_utf16().count() <= n
}
async fn definition(
    State(app): State<App>,
    h: HeaderMap,
    method: Method,
    Path(params): Path<HashMap<String, Uuid>>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let r = role(&mut a, true).await?;
    let old = params.get("id");
    if let Some(id) = old {
        let rev = v["revision"].as_i64().filter(|x| *x > 0).ok_or_else(bad)?;
        let (owner, current): (Option<Uuid>, i32) =
            repo::definition(&mut a.tx, a.space, *id).await?;
        if r != "admin" && owner != Some(a.uid) {
            return Err(denied());
        }
        if rev != current as i64 {
            return Err(conflict());
        }
        if method == Method::DELETE {
            repo::delete_label(&mut a.tx, a.space, *id).await?;
            a.tx.commit().await?;
            return Ok(Json(json!({"id":id})));
        }
    }
    let l: Label = serde_json::from_value(v["label"].clone()).map_err(|_| bad())?;
    let name = l.name.trim();
    let desc = l.description.trim();
    let aliases: Vec<_> = l.aliases.iter().map(|s| s.trim().to_owned()).collect();
    if !matches!(
        l.color.as_str(),
        "teal" | "blue" | "violet" | "amber" | "rose" | "green"
    ) || name.is_empty()
        || !valid(name, 48)
        || !valid(desc, 240)
        || aliases.len() > 16
        || aliases.iter().any(|s| s.is_empty() || !valid(s, 48))
    {
        return Err(bad());
    }
    let (id, revision) = repo::save_label(
        &mut a,
        old,
        repo::LabelWrite {
            name,
            color: &l.color,
            description: desc,
            inherit: l.inherit,
            aliases,
        },
    )
    .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"id":id,"revision":revision})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    id: Uuid,
    revision: i32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    items: Vec<Uuid>,
    labels: Vec<Revision>,
}
async fn batch(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
    Json(b): Json<Batch>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let ids: Vec<_> = b.labels.iter().map(|l| l.id).collect();
    if !(2..=100).contains(&b.items.len())
        || !(1..=20).contains(&ids.len())
        || b.items.iter().collect::<HashSet<_>>().len() != b.items.len()
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        || b.labels.iter().any(|l| l.revision <= 0)
    {
        return Err(bad());
    }
    role(&mut a, true).await?;
    trail(&mut a, &t).await?;
    let rows = repo::lock_item()
        .bind(a.space)
        .bind(t.item)
        .bind(&b.items)
        .bind(a.uid)
        .fetch_all(&mut *a.tx)
        .await?;
    if rows.len() != b.items.len() {
        return Err(Error(Code::NOT_FOUND));
    }
    let live: Vec<(Uuid, i32)> = repo::lock_labels()
        .bind(a.space)
        .bind(&ids)
        .fetch_all(&mut *a.tx)
        .await?;
    if b.labels.iter().any(|l| !live.contains(&(l.id, l.revision))) {
        return Err(conflict());
    }
    let added = repo::add_label()
        .bind(&b.items)
        .bind(&ids)
        .bind(a.space)
        .execute(&mut *a.tx)
        .await?
        .rows_affected();
    a.tx.commit().await?;
    Ok(Json(json!({"items":b.items.len(),"added":added})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/labels", get(read).post(definition))
        .route("/api/labels/{id}", put(definition).delete(definition))
        .route("/api/labels/assignment", put(assign))
        .route("/api/labels/batch", post(batch))
}
