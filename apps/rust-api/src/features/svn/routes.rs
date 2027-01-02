use super::service::{bad, progress};
pub(crate) use super::service::{call, Store};
use crate::*;
async fn inspect(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(progress(&app, &mut a, id, "inspect").await?))
}
async fn reject(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args["action"] == "reject" {
        return Ok(Json(progress(&app, &mut a, id, "reject").await?));
    }
    if args["action"] != "approve" {
        return Err(bad());
    }
    progress(&app, &mut a, id, "inspect").await?;
    Ok(Json(super::service::approve(app, h, id, a).await?))
}
pub fn routes() -> Router<App> {
    Router::new().route(
        "/api/personal-drives/google-commit-requests/{id}",
        get(inspect).post(reject),
    )
}
