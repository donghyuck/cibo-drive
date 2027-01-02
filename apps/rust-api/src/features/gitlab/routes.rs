pub(crate) use super::service::{inspect, original, read};
use crate::*;
pub async fn web(
    State(app): State<App>,
    h: HeaderMap,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(read(&app, &mut a, &args, false).await?))
}
