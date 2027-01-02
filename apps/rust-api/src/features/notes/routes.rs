use super::service::Note;
use crate::*;

async fn list(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(super::service::web(&mut a, Some(id), None).await?))
}
async fn get_note(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(
        super::service::web(&mut a, None, Some(id))
            .await?
            .pop()
            .ok_or(Error(Code::NOT_FOUND))?,
    ))
}

async fn save(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(q): Json<Note>,
) -> Result<Response> {
    let a = actor(&app, &h, false).await?;
    let note = super::service::save(a, id, q).await?;
    Ok((Code::CREATED, Json(json!({"id":note}))).into_response())
}
async fn edit(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(q): Json<Note>,
) -> Result<Code> {
    let a = actor(&app, &h, false).await?;
    super::service::edit(a, id, q).await?;
    Ok(Code::NO_CONTENT)
}
async fn remove(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let a = actor(&app, &h, false).await?;
    super::service::remove(a, id).await?;
    Ok(Code::NO_CONTENT)
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/api/notes/{id}/author-avatar", get(avatar))
        .route("/api/files/{id}/notes", get(list).post(save))
        .route("/api/notes/{id}", get(get_note).patch(edit).delete(remove))
}

async fn avatar(State(app): State<App>, h: HeaderMap, Path(note): Path<Uuid>) -> Result<Response> {
    use std::sync::{LazyLock, Mutex};
    use std::time::Instant;
    type Item = (String, String, axum::body::Bytes, Instant);
    static CACHE: LazyLock<Mutex<std::collections::VecDeque<Item>>> =
        LazyLock::new(Default::default);
    static FETCH: Semaphore = Semaphore::const_new(6);
    let missing = || Error(Code::NOT_FOUND);
    let mut a = actor(&app, &h, false).await?;
    let picture:Option<String>=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT u.prfl_img_url FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr JOIN user_acnt u ON u.acnt_idntfr=d.author_id WHERE f.s3_objt_key IS NOT NULL AND d.id=$4")).bind(a.space).bind(a.uid).bind(false).bind(note).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    let mut url = url::Url::parse(&picture.filter(|s| s.len() <= 2048).ok_or_else(missing)?)
        .map_err(|_| missing())?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url
            .host_str()
            .is_some_and(|s| s.ends_with(".googleusercontent.com"))
    {
        return Err(missing());
    }
    url.set_fragment(None);
    let output = |kind: &str, body: axum::body::Bytes| {
        Response::builder()
            .header("content-type", kind)
            .header("x-content-type-options", "nosniff")
            .body(Body::from(body))
            .unwrap()
    };
    {
        let mut cache = CACHE.lock().map_err(|_| missing())?;
        cache.retain(|v| v.3.elapsed() < Duration::from_secs(300));
        if let Some((_, mime, body, _)) = cache.iter().find(|v| v.0 == url.as_str()) {
            return Ok(output(mime, body.clone()));
        }
    }
    let _permit = FETCH.try_acquire().map_err(|_| missing())?;
    let r = app
        .http
        .get(url.clone())
        .timeout(Duration::from_millis(3500))
        .send()
        .await
        .map_err(|_| missing())?;
    let kind = header(r.headers(), "content-type")
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        kind.as_str(),
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif"
    ) {
        return Err(missing());
    }
    let b = axum::body::Bytes::from(
        cloud_auth::bytes(r, 128 * 1024)
            .await
            .map_err(|_| missing())?,
    );
    let mut cache = CACHE.lock().map_err(|_| missing())?;
    while cache.len() >= 64 || cache.iter().map(|v| v.2.len()).sum::<usize>() + b.len() > 2097152 {
        cache.pop_front();
    }
    cache.push_back((url.to_string(), kind.clone(), b.clone(), Instant::now()));
    Ok(output(&kind, b))
}
