use crate::features::team_drive::repo;
use crate::*;

#[derive(Deserialize)]
struct StatusQuery {
    file: Option<Uuid>,
}

async fn status(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<StatusQuery>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let connection: String = repo::token_status(&mut a.tx, a.uid, a.space).await?;
    let document: Value = if let Some(id) = q.file {
        repo::status()
            .bind(a.space)
            .bind(a.uid)
            .bind(false)
            .bind(id)
            .bind(rag::enabled().then(rag::model_id))
            .fetch_one(&mut *a.tx)
            .await?
    } else {
        Value::Null
    };
    Ok(Json(json!({"connection":connection,"document":document})))
}

async fn info(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let data = repo::info()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(id)
        .bind(rag::enabled().then(rag::model_id))
        .fetch_one(&mut *a.tx)
        .await?;
    Ok(Json(data))
}

#[derive(Deserialize)]
struct Recents {
    ids: String,
}

async fn recent(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Recents>,
) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    let mut ids = Vec::new();
    for (n, raw) in q.ids.split(',').enumerate() {
        if n >= 18 || raw.len() != 36 {
            return Err(Error(Code::BAD_REQUEST));
        }
        let id = Uuid::parse_str(raw).map_err(|_| Error(Code::BAD_REQUEST))?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let data = repo::recent()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(ids)
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(Json(data))
}

async fn chapters(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<(Code, Json<Value>)> {
    let mut a = actor(&app, &h, false).await?;
    let data: Value = repo::chapters()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(id)
        .fetch_one(&mut *a.tx)
        .await?;
    let code = if data["status"] == "processing" {
        Code::ACCEPTED
    } else {
        Code::OK
    };
    Ok((code, Json(data)))
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/files/{id}/chapters", get(chapters))
        .route("/api/files/{id}/info", get(info))
        .route("/api/question-status", get(status))
        .route("/api/recent-files", get(recent))
}
