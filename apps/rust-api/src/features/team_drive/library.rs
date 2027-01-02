use crate::features::team_drive::repo;
use crate::*;

#[derive(Deserialize)]
pub(crate) struct Folder {
    pub(crate) id: Option<Uuid>,
}

pub(crate) async fn directory(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Folder>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut dir: Value = repo::directory()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(q.id)
        .bind(rag::enabled().then(rag::model_id))
        .fetch_one(&mut *a.tx)
        .await?;
    if q.id.is_none() {
        dir["roots"] = json!(web::root_list(&mut a).await?);
    }
    Ok(Json(dir))
}

#[derive(Deserialize)]
pub(crate) struct Create {
    pub(crate) parent: Uuid,
    pub(crate) name: String,
}
pub(crate) async fn create(
    State(app): State<App>,
    h: HeaderMap,
    Json(q): Json<Create>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let name = q.name.trim();
    if matches!(name, "" | "." | "..")
        || name.encode_utf16().count() > 200
        || name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    repo::lock_create(&mut a.tx, a.space).await?;
    let id: Uuid = repo::create_folder()
        .bind(a.space)
        .bind(a.uid)
        .bind(q.parent)
        .bind(name)
        .fetch_one(&mut *a.tx)
        .await?;
    repo::log_folder(&mut a.tx, a.uid, id).await?;
    a.tx.commit().await?;
    Ok((
        Code::CREATED,
        Json(json!({"id":id,"size":null,"sha256":null})),
    )
        .into_response())
}

async fn destinations(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    let list = repo::destinations()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(id)
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(Json(list))
}

#[derive(Deserialize)]
struct Revision {
    revision: Option<i32>,
}
async fn thumbnail(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<Revision>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    if q.revision.is_some_and(|v| v < 0) {
        return Err(Error(Code::BAD_REQUEST));
    }
    let bytes: Vec<u8> = repo::thumbnail()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(id)
        .bind(q.revision)
        .fetch_one(&mut *a.tx)
        .await?;
    Ok((
        [
            ("content-type", "image/jpeg"),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Team {
    space_id: i32,
}
async fn choose(State(app): State<App>, h: HeaderMap, Json(q): Json<Team>) -> Result<Code> {
    if q.space_id <= 0 {
        return Err(Error(Code::BAD_REQUEST));
    }
    let updated = repo::select_space()
        .bind(cookie(&h)?)
        .bind(q.space_id)
        .execute(&app.pool)
        .await?;
    if updated.rows_affected() != 1 {
        return Err(Error(Code::FORBIDDEN));
    }
    Ok(Code::NO_CONTENT)
}
async fn seen(State(app): State<App>, h: HeaderMap) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    repo::mark_seen(&mut a.tx, a.uid).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/me/access-events", get(events))
        .route("/api/folder", get(directory))
        .route("/api/folders", post(create))
        .route("/api/destinations/{id}", get(destinations))
        .route("/api/files/{id}/thumbnail", get(thumbnail))
        .route("/api/teams/active", post(choose))
        .route("/api/onboarding/seen", post(seen))
}

async fn access_snapshot(app: &Server, key: &str) -> Result<Option<String>> {
    Ok(repo::access_snapshot()
        .bind(key)
        .fetch_optional(&app.pool)
        .await?)
}
async fn events(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    let key = cookie(&h)?;
    let a = management::member(&app, &h, false).await?;
    if a.space.is_none() {
        return Ok(Code::NO_CONTENT.into_response());
    }
    a.tx.commit().await?;
    let initial = access_snapshot(&app, &key).await?;
    let stream =
        futures_util::stream::unfold((app, key, initial, 0u8), |(app, key, last, n)| async move {
            if n >= 13 {
                return None;
            }
            let (message, snapshot, step) = if n == 0 {
                ("retry: 2000\ndata: refresh\n\n", last, 1)
            } else {
                tokio::time::sleep(Duration::from_secs(25)).await;
                if n == 12 {
                    return None;
                }
                let current = access_snapshot(&app, &key).await.ok().flatten();
                let text = if last == current {
                    ": keep-alive\n\n"
                } else {
                    "data: refresh\n\n"
                };
                let step = if current.is_none() { 13 } else { n + 1 };
                (text, current, step)
            };
            Some((
                Ok::<_, std::convert::Infallible>(message),
                (app, key, snapshot, step),
            ))
        });
    Ok(Response::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(stream))
        .unwrap())
}
