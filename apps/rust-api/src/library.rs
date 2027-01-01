use super::*;

#[derive(Deserialize)]
pub(super) struct Folder {
    pub(super) id: Option<Uuid>,
}

pub(super) async fn directory(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Folder>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut dir: Value = sqlx::query_scalar(concat!(
        include_str!("tree.sql"),
        include_str!("directory.sql")
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(q.id)
    .bind(rag::port().map(|_| rag::model_id()))
    .fetch_one(&mut *a.tx)
    .await?;
    if q.id.is_none() {
        dir["roots"] = json!(web::root_list(&mut a).await?);
    }
    Ok(Json(dir))
}

#[derive(Deserialize)]
pub(super) struct Create {
    pub(super) parent: Uuid,
    pub(super) name: String,
}
pub(super) async fn create(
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
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    let id: Uuid = sqlx::query_scalar("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,creatr_acnt_idntfr,storage_id)
      SELECT $1,p.artcl_idntfr,normalize($4::text,NFC),$2,p.storage_id
      FROM doc_artcl p JOIN object_storage s USING(storage_id)
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.doc_space_idntfr AND m.acnt_idntfr=$2
      WHERE p.doc_space_idntfr=$1 AND p.artcl_idntfr=$3 AND s.owner_space_idntfr=$1 AND NOT s.writes_paused
        AND p.del_grp_idntfr IS NULL AND p.s3_objt_key IS NULL AND m.team_role_cd IN ('admin','editor')
        AND drive_root_allowed($2,$1,p.storage_id,'create') RETURNING artcl_idntfr")
        .bind(a.space).bind(a.uid).bind(q.parent).bind(name).fetch_one(&mut *a.tx).await?;
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'folder.create',$2)")
        .bind(a.uid).bind(id).execute(&mut *a.tx).await?;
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
    let list = sqlx::query_scalar(concat!(
        include_str!("tree.sql"),
        "
      , counts AS (SELECT parent,count(*) AS n FROM tree
        CROSS JOIN LATERAL unnest(ids[1:cardinality(ids)-1]) AS ancestors(parent)
        WHERE s3_objt_key IS NOT NULL GROUP BY parent)
      SELECT jsonb_build_object('id',artcl_idntfr,'path',path,'file_count',coalesce(n,0))
      FROM tree LEFT JOIN counts ON parent=artcl_idntfr
      WHERE s3_objt_key IS NULL AND NOT ($4::uuid=ANY(ids))
        AND storage_id=(SELECT storage_id FROM tree WHERE artcl_idntfr=$4) ORDER BY path"
    ))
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
    let bytes: Vec<u8> = sqlx::query_scalar(concat!(include_str!("tree.sql"),"
      SELECT t.thmb_img FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE f.artcl_idntfr=$4 AND ($5::integer IS NULL OR f.cn_ver_no=$5) AND t.thmb_img IS NOT NULL"))
        .bind(a.space).bind(a.uid).bind(false).bind(id).bind(q.revision).fetch_one(&mut *a.tx).await?;
    Ok((
        [
            ("content-type", "image/jpeg"),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

async fn notes(a: &mut Actor, file: Option<Uuid>, note: Option<Uuid>) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar(concat!(include_str!("tree.sql"),"
      SELECT jsonb_build_object('id',d.id,'fileId',d.file_id,'fileName',f.artcl_nm,'path',f.path[1:cardinality(f.path)-1],
        'authorId',d.author_id,'author',u.user_eml_addr,'title',d.title,'body',d.body,'sourceUrl',d.source_url,
        'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
        'updatedAt',to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
        'authorPicture',CASE WHEN u.prfl_img_url IS NOT NULL THEN '/api/notes/'||d.id||'/author-avatar' END)
      FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr LEFT JOIN user_acnt u ON u.acnt_idntfr=d.author_id
      WHERE f.s3_objt_key IS NOT NULL AND ($4::uuid IS NULL OR d.file_id=$4) AND ($5::uuid IS NULL OR d.id=$5)
      ORDER BY d.updated_at DESC,d.id"))
        .bind(a.space).bind(a.uid).bind(false).bind(file).bind(note).fetch_all(&mut *a.tx).await?)
}
async fn list(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(notes(&mut a, Some(id), None).await?))
}
async fn get_note(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(
        notes(&mut a, None, Some(id))
            .await?
            .pop()
            .ok_or(Error(Code::NOT_FOUND))?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Note {
    title: String,
    body: String,
    source_url: Option<String>,
    expected_updated_at: Option<String>,
}
impl Note {
    fn validate(&self, editing: bool) -> Result<()> {
        if self.title.trim().is_empty()
            || self.body.trim().is_empty()
            || self.title.trim().encode_utf16().count() > 160
            || self.body.trim().encode_utf16().count() > 12000
            || self.expected_updated_at.is_some() != editing
        {
            return Err(Error(Code::BAD_REQUEST));
        }
        if let Some(v) = self.source_url.as_deref().filter(|s| !s.is_empty()) {
            if v.encode_utf16().count() > 2048
                || !reqwest::Url::parse(v).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
            {
                return Err(Error(Code::BAD_REQUEST));
            }
        }
        Ok(())
    }
}
async fn save(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(q): Json<Note>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    q.validate(false)?;
    let note: Uuid = sqlx::query_scalar(concat!(include_str!("tree.sql"),"
        INSERT INTO document_note(file_id,author_id,title,body,source_url)
        SELECT f.artcl_idntfr,$2,$5,$6,nullif($7::text,'') FROM tree f
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL AND m.team_role_cd IN ('admin','editor')
        RETURNING id"))
        .bind(a.space).bind(a.uid).bind(false).bind(id).bind(q.title.trim()).bind(q.body.trim())
        .bind(q.source_url).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok((Code::CREATED, Json(json!({"id":note}))).into_response())
}
async fn edit(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(q): Json<Note>,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    q.validate(true)?;
    let changed = sqlx::query(concat!(include_str!("tree.sql"),"
        UPDATE document_note d SET title=$5,body=$6,source_url=nullif($7::text,''),updated_at=clock_timestamp()
        FROM tree f,doc_space_acs_authrt m WHERE d.file_id=f.artcl_idntfr AND d.id=$4
        AND m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$2))
        AND to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')=$8"))
        .bind(a.space).bind(a.uid).bind(false).bind(id).bind(q.title.trim()).bind(q.body.trim())
        .bind(q.source_url).bind(q.expected_updated_at).execute(&mut *a.tx).await?;
    if changed.rows_affected() != 1 {
        return Err(Error(Code::CONFLICT));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
async fn remove(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let changed = sqlx::query(concat!(
        include_str!("tree.sql"),
        "
        DELETE FROM document_note d USING tree f,doc_space_acs_authrt m
        WHERE d.file_id=f.artcl_idntfr AND d.id=$4 AND m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$2))"
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(id)
    .execute(&mut *a.tx)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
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
    let updated = sqlx::query(
        "UPDATE lgn_ssn s SET active_space_idntfr=m.doc_space_idntfr
       FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
       WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND m.acnt_idntfr=s.acnt_idntfr
       AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'",
    )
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
    sqlx::query("UPDATE user_acnt SET onboarding_seen_at=coalesce(onboarding_seen_at,now()) WHERE acnt_idntfr=$1 AND acnt_stts_cd='active'")
        .bind(a.uid).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/notes/{id}/author-avatar", get(avatar))
        .route("/api/me/access-events", get(events))
        .route("/api/folder", get(directory))
        .route("/api/folders", post(create))
        .route("/api/destinations/{id}", get(destinations))
        .route("/api/files/{id}/thumbnail", get(thumbnail))
        .route("/api/files/{id}/notes", get(list).post(save))
        .route("/api/notes/{id}", get(get_note).patch(edit).delete(remove))
        .route("/api/teams/active", post(choose))
        .route("/api/onboarding/seen", post(seen))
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
    let picture:Option<String>=sqlx::query_scalar(concat!(include_str!("tree.sql"),"SELECT u.prfl_img_url FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr JOIN user_acnt u ON u.acnt_idntfr=d.author_id WHERE f.s3_objt_key IS NOT NULL AND d.id=$4")).bind(a.space).bind(a.uid).bind(false).bind(note).fetch_one(&mut *a.tx).await?;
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

async fn access_snapshot(app: &Server, key: &str) -> Result<Option<String>> {
    Ok(sqlx::query_scalar("SELECT md5(jsonb_build_array(a.role_cd,m.team_role_cd,m.trash_purge_yn,m.root_acl_enabled,m.doc_space_idntfr,(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.storage_id) FROM team_drive_permission p WHERE p.account_id=a.acnt_idntfr AND p.space_id=m.doc_space_idntfr))::text) FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) JOIN doc_space_acs_authrt m USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND a.acnt_stts_cd='active' AND (m.doc_space_idntfr=s.active_space_idntfr OR s.active_space_idntfr IS NULL AND m.default_yn)").bind(key).fetch_optional(&app.pool).await?)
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
