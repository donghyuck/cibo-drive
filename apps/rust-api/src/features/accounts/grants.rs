// All writes in this module are scoped to the current web session's account.
// Revoking mail access invalidates outstanding send and attachment approvals.
use crate::features::accounts::repo;
use crate::*;
use axum::routing::patch;

async fn toggle(
    State(app): State<App>,
    h: HeaderMap,
    uri: axum::http::Uri,
    Path(id): Path<Uuid>,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args.as_object().is_none_or(|v| v.len() != 1) {
        return Err(Error(Code::BAD_REQUEST));
    }
    let field = uri.path().rsplit('/').next().unwrap_or_default();
    let row = repo::toggle(&mut a, field, id, args).await?.ok_or(Error(
        if Uuid::parse_str(field).is_ok() {
            Code::NOT_FOUND
        } else {
            Code::FORBIDDEN
        },
    ))?;
    a.tx.commit().await?;
    Ok(Json(row))
}

async fn remove(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let row = repo::remove_mail(&mut a.tx, id, a.uid).await?;
    if row.rows_affected() != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}

async fn tokens(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    let rows = repo::available_tokens()
        .bind(a.uid)
        .bind(a.space)
        .bind(format!("{}/api/mcp", cloud_auth::origin()))
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(Json(rows))
}

async fn sending(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    actor(&app, &h, false).await?;
    let host = env::var("CIBO_BIZBEE_SMTP_HOST").unwrap_or_default();
    let port = env::var("CIBO_BIZBEE_SMTP_PORT").unwrap_or_default();
    let bizbee = !host.trim().is_empty()
        && host
            .trim()
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        && matches!(port.trim(), "" | "465" | "587");
    Ok(Json(json!({"naver":true,"bizbee":bizbee})))
}

async fn connections(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let entries: Vec<Value> = repo::svn_connections(&mut a.tx, a.uid).await?;
    Ok(Json(
        json!({"configured":web::configured(),"connections":entries}),
    ))
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-svn", get(connections).post(dav::connect))
        .route("/api/personal-mail/sending", get(sending))
        .route("/api/personal-mail/chat-send-connections", get(tokens))
        .route("/api/personal-mail/{id}", patch(toggle).delete(remove))
        .route("/api/personal-mail/{id}/send", patch(toggle))
        .route("/api/personal-mail/{id}/chat-send", patch(toggle))
        .route("/api/personal-mail/{id}/attachments", patch(toggle))
        .route("/api/personal-mail/{id}/drive-attachments", patch(toggle))
}
