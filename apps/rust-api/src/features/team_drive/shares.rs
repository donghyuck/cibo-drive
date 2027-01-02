use crate::*;
use axum::{body::Bytes, extract::MatchedPath, routing::delete};
use cloud_auth::{bad, denied};
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
async fn access(app: &Server, h: &HeaderMap, file: Uuid, write: bool) -> Result<(Actor, bool)> {
    let mut a = actor(app, h, false).await?;
    let admin:bool=sqlx::query_scalar("SELECT team_role_cd='admin' FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND team_role_cd IN ('admin','editor') FOR SHARE").bind(a.space).bind(a.uid).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let allowed:bool=sqlx::query_scalar("SELECT drive_root_allowed($3,$2,storage_id,$4) FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND s3_objt_key IS NOT NULL AND del_grp_idntfr IS NULL FOR SHARE").bind(file).bind(a.space).bind(a.uid).bind(if write{"update"}else{"read"}).fetch_one(&mut *a.tx).await?;
    if !allowed {
        return Err(denied());
    }
    Ok((a, admin))
}
async fn list(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Value>>> {
    let (mut a, admin) = access(&app, &h, id, false).await?;
    Ok(Json(
        sqlx::query_scalar(include_str!("sql/share-list.sql"))
            .bind(id)
            .bind(a.space)
            .bind(a.uid)
            .bind(admin)
            .fetch_all(&mut *a.tx)
            .await?,
    ))
}
async fn create(
    State(app): State<App>,
    h: HeaderMap,
    Path(file): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Response> {
    let (mut a, _) = access(&app, &h, file, true).await?;
    let expires = v["expiresAt"]
        .as_str()
        .filter(|s| {
            s.ends_with('Z')
                && s.len() <= 40
                && s.as_bytes().get(10) == Some(&b'T')
                && v.as_object().is_some_and(|o| o.len() == 2)
        })
        .ok_or_else(bad)?;
    let download = v["allowDownload"].as_bool().ok_or_else(bad)?;
    if !sqlx::query_scalar::<_, bool>("SELECT $1::text::timestamptz>clock_timestamp()")
        .bind(expires)
        .fetch_one(&mut *a.tx)
        .await
        .map_err(|_| bad())?
    {
        return Err(bad());
    }
    let token = cloud_auth::nonce();
    let id: Uuid = sqlx::query_scalar(include_str!("sql/share-create.sql"))
        .bind(file)
        .bind(a.space)
        .bind(a.uid)
        .bind(hash(&token))
        .bind(expires)
        .bind(download)
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok((
        Code::CREATED,
        Json(json!({"id":id,"path":format!("/shared.html#{token}")})),
    )
        .into_response())
}
async fn revoke(
    State(app): State<App>,
    h: HeaderMap,
    Path((file, id)): Path<(Uuid, Uuid)>,
) -> Result<Code> {
    let (mut a, admin) = access(&app, &h, file, true).await?;
    sqlx::query("UPDATE team_file_share SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1 AND file_id=$2 AND space_id=$3 AND (creator_id=$4 OR $5) RETURNING id").bind(id).bind(file).bind(a.space).bind(a.uid).bind(admin).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
async fn guest(
    State(app): State<App>,
    path: MatchedPath,
    h: HeaderMap,
    body: Bytes,
) -> Result<Response> {
    let download = path.as_str().ends_with("/download");
    let v: Value = match header(&h, "content-type").unwrap_or("").split(';').next() {
        Some("application/json") => serde_json::from_slice(&body).map_err(|_| missing())?,
        Some("application/x-www-form-urlencoded") if body.len() <= 1024 => {
            json!(url::form_urlencoded::parse(&body)
                .into_owned()
                .collect::<std::collections::HashMap<_, _>>())
        }
        _ => return Err(missing()),
    };
    let token = v["token"]
        .as_str()
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        })
        .ok_or_else(missing)?;
    let offset = v
        .get("offset")
        .map(|v| {
            v.as_i64()
                .filter(|n| (0..=8192).contains(n))
                .ok_or_else(missing)
        })
        .transpose()?
        .unwrap_or(0) as i32;
    let mut tx = app.pool.begin().await?;
    let row: Value = sqlx::query_scalar(include_str!("sql/share-guest.sql"))
        .bind(hash(token))
        .bind(download)
        .bind(offset)
        .fetch_one(&mut *tx)
        .await?;
    let allowed = row["valid"] == true && (!download || row["allow_download"] == true);
    sqlx::query("INSERT INTO team_file_share_access(share_id,action,allowed) VALUES ($1,$2,$3)")
        .bind(records::id(&row["id"])?)
        .bind(if download { "download" } else { "view" })
        .bind(allowed)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if !allowed {
        return Err(if download { denied() } else { missing() });
    }
    if download {
        let storage = row["storage_id"].as_i64().ok_or_else(missing)? as i32;
        let key = records::id(&row["object_key"])?.to_string();
        let target = storage::resolve(&app, storage).await?;
        let url = target
            .bucket
            .get_object(Some(&target.credentials), &key)
            .sign(Duration::from_secs(120));
        let r = app.http.get(url).send().await?.error_for_status()?;
        let encoded: String = row["name"]
            .as_str()
            .ok_or_else(missing)?
            .bytes()
            .map(|b| format!("%{b:02X}"))
            .collect();
        return Ok(Response::builder()
            .header("content-type", "application/octet-stream")
            .header("x-content-type-options", "nosniff")
            .header(
                "content-disposition",
                format!("attachment; filename*=UTF-8''{encoded}"),
            )
            .body(Body::from_stream(r.bytes_stream()))
            .unwrap());
    }
    let text = row["parts"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n\n")
        })
        .unwrap_or_default();
    Ok(Json(json!({"name":row["name"],"expiresAt":row["expires_at"],"allowDownload":row["allow_download"],"processing":row["extraction"]=="processing","text":text,"nextOffset":(offset as i64+20<row["total"].as_i64().unwrap_or(0)).then_some(offset+20)})).into_response())
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/files/{id}/shares", get(list).post(create))
        .route("/api/files/{id}/shares/{share}", delete(revoke))
        .route("/api/shared/view", post(guest))
        .route("/api/shared/download", post(guest))
}
