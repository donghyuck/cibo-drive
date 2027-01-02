// Account operations are restricted to the isolated server. Lock accounts in ID order.
use super::service::conflict;
use crate::features::accounts::repo;
use crate::*;
use cloud_auth::denied;
async fn close(app: &Server, h: &HeaderMap, target: Option<Uuid>, v: Value) -> Result<Response> {
    let mut tx = app.pool.begin().await?;
    let caller: Uuid = repo::session_owner(&mut tx, params!(cookie(h)?))
        .await?
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let id = target.unwrap_or(caller);
    let permanent = target.is_some();
    if target == Some(caller)
        || v["id"] != json!(id)
        || v["action"] != if permanent { "delete" } else { "withdraw" }
    {
        return Err(denied());
    }
    repo::lock_accounts(&mut tx, caller, id).await?;
    let allowed = repo::verify_session(
        &mut tx,
        params!(cookie(h)?, caller, permanent, header(h, "x-cibo-team")),
    )
    .await?;
    if allowed.is_none() {
        return Err(denied());
    }
    repo::verify_identity(&mut tx, params!(id, v["email"].as_str(), login::master()))
        .await?
        .ok_or_else(conflict)?;
    if permanent {
        repo::purge(&mut tx, id).await?;
        tx.commit().await?;
        return Ok(Json(json!({"deleted":true})).into_response());
    }
    repo::disconnect(&mut tx, id).await?;
    let until: String = repo::schedule_deletion(&mut tx, id).await?;
    tx.commit().await?;
    Ok((
        [(
            "set-cookie",
            "cibo_session=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict",
        )],
        Json(json!({"until":until})),
    )
        .into_response())
}
async fn withdraw(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    close(&app, &h, None, v).await
}
async fn delete(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Response> {
    close(&app, &h, Some(id), v).await
}
async fn edit(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let a = management::member(&app, &h, true).await?;
    super::service::edit(a, id, v).await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/accounts/{id}", post(edit))
        .route("/api/admin/accounts/{id}/delete", post(delete))
        .route("/api/me/withdraw", post(withdraw))
}
