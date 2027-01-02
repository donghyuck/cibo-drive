// Disconnect the local association only. Never delete a remote object.
use crate::features::personal_drive::repo;
use crate::*;
use axum::{extract::MatchedPath, routing::delete};

async fn disconnect(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Path(id): Path<Uuid>,
) -> Result<Code> {
    let mut a = management::member(&app, &h, false).await?;
    repo::disconnect(&mut a, id, route.as_str()).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}

async fn settings(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let allowed: bool = repo::team_role()
        .bind(a.space)
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?;
    if !allowed {
        return Err(Error(Code::FORBIDDEN));
    }
    let data: Value = repo::settings()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .fetch_one(&mut *a.tx)
        .await?;
    Ok(Json(data))
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-drives/{id}", delete(disconnect))
        .route("/api/personal-svn/{id}", delete(disconnect))
        .route("/api/gitlab/connections/{id}", delete(disconnect))
        .route("/api/gitlab/projects/{id}", delete(disconnect))
        .route(
            "/api/personal-svn/folders/{id}/import",
            post(dav::save_folder),
        )
        .route(
            "/api/personal-svn/folders/{id}/settings",
            get(settings).put(dav::save_folder),
        )
}
