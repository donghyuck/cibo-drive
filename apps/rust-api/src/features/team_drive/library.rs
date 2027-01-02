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
    let mut dir: Value = sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/directory.sql")
    ))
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
        include_str!("../../platform/sql/tree.sql"),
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
    let bytes: Vec<u8> = sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"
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
        .route("/api/me/access-events", get(events))
        .route("/api/folder", get(directory))
        .route("/api/folders", post(create))
        .route("/api/destinations/{id}", get(destinations))
        .route("/api/files/{id}/thumbnail", get(thumbnail))
        .route("/api/teams/active", post(choose))
        .route("/api/onboarding/seen", post(seen))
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
