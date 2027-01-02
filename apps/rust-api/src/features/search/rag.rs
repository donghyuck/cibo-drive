pub(crate) use super::service::*;
use crate::*;
pub async fn web(
    State(app): State<App>,
    h: HeaderMap,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args["compare"] == true {
        return Ok(Json(books::compare(&app, &mut a, &args, false).await?));
    }
    Ok(Json(search(&app, &mut a, &args, false).await?))
}
