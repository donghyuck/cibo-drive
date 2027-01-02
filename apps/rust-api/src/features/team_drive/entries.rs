pub(crate) use super::service::apply;
use super::service::plan;
use crate::features::team_drive::repo;
use crate::*;
use cloud_auth::{bad, denied};
async fn impact(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(plan(&mut a, id).await?.0))
}
async fn trash(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    repo::verify_trash(&mut a.tx, a.space, a.uid)
        .await?
        .ok_or_else(denied)?;
    let mut rows: Vec<Value> = repo::trash_entry()
        .bind(a.space)
        .bind(a.uid)
        .fetch_all(&mut *a.tx)
        .await?;
    let ids = rows
        .iter()
        .filter(|r| r["folder"] == true)
        .map(|r| records::id(&r["id"]))
        .collect::<Result<Vec<_>>>()?;
    if !ids.is_empty() {
        let links: Vec<Value> = repo::trash_plan()
            .bind(a.space)
            .bind(ids)
            .bind(a.uid)
            .fetch_all(&mut *a.tx)
            .await?;
        for l in links {
            let url = url::Url::parse(l["address"].as_str().ok_or_else(bad)?).map_err(|_| bad())?;
            let name = url
                .path()
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .filter(|v| !v.is_empty())
                .or(url.host_str())
                .ok_or_else(bad)?;
            let mut svn = json!({"repository":dav::decode(name)?,"path":l["directory"],"push":{"create":l["push_create"],"update":l["push_update"],"delete":l["push_delete"]},"create":l["allow_create"],"update":l["allow_update"],"delete":l["allow_delete"]});
            if l["owned"] == true {
                svn["address"] = l["address"].clone()
            } else if l["admin"] == true {
                svn["canDisconnect"] = json!(true)
            }
            if let Some(item) = rows.iter_mut().find(|r| r["id"] == l["folder_id"]) {
                item["svn"] = svn
            }
        }
    }
    Ok(Json(rows))
}
async fn change(
    State(app): State<App>,
    h: HeaderMap,
    Path((id, op)): Path<(Uuid, String)>,
    body: axum::body::Bytes,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let v: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|_| bad())?
    };
    apply(&mut a, id, &op, &v).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/trash", get(trash))
        .route("/api/entries/{id}/impact", get(impact))
        .route("/api/entries/{id}/{action}", post(change))
}
