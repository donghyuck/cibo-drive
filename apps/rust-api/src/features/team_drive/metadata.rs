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
    let connection: String = sqlx::query_scalar(
        "SELECT CASE WHEN max(frst_inq_dt) IS NOT NULL THEN 'verified'
         WHEN count(*)>0 THEN 'approved' ELSE 'unconnected' END
         FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2
         AND oauth_clnt_id='cibo-chatgpt' AND pkce_challenge IS NULL
         AND coalesce(rfrsh_expry_dt,expry_dt)>now()",
    )
    .bind(a.uid)
    .bind(a.space)
    .fetch_one(&mut *a.tx)
    .await?;
    let document: Value = if let Some(id) = q.file {
        sqlx::query_scalar(concat!(
            include_str!("../../platform/sql/tree.sql"),
            "SELECT jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'state',
             CASE WHEN $5::text IS NULL THEN 'disabled'
              WHEN t.prcs_stts_cd='failed' OR t.idx_stts_cd='failed' THEN 'failed'
              WHEN t.prcs_stts_cd='empty' THEN 'empty'
              WHEN t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready' AND t.idx_mdl_nm=$5 THEN 'ready'
              ELSE 'pending' END)
             FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
             WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL"
        ))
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
    let data = sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/file_info.sql")
    ))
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
    let data = sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/recent.sql")
    ))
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
    let data: Value = sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/chapters.sql")
    ))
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
