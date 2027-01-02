use crate::features::ai::repo;
use crate::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, denied};

// A service administrator or invite recipient may not yet belong to a team.
// This context must never be used to authorize team file access.
pub(crate) struct Account {
    pub(crate) uid: Uuid,
    pub(crate) space: Option<i32>,
    pub(crate) tx: Tx,
}
pub(crate) async fn member(app: &Server, h: &HeaderMap, admin: bool) -> Result<Account> {
    let mut tx = app.pool.begin().await?;
    let (uid, space, active, is_admin): (Uuid, Option<i32>, bool, bool) = repo::session_member()
        .bind(cookie(h)?)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error(Code::UNAUTHORIZED))?;
    if !active
        || (admin && !is_admin)
        || (h.contains_key("x-cibo-team")
            && header(h, "x-cibo-team") != Some(space.unwrap_or(0).to_string().as_str()))
    {
        return Err(denied());
    }
    Ok(Account { uid, space, tx })
}
async fn accounts(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = member(&app, &h, true).await?;
    Ok(Json(
        repo::list_accounts()
            .bind(login::master())
            .fetch_all(&mut *a.tx)
            .await?,
    ))
}
async fn pending(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = member(&app, &h, true).await?;
    let n: i64 = repo::pending_count(&mut a.tx).await?;
    Ok(Json(json!({"count":n})))
}
async fn policy(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let mut a = member(&app, &h, true).await?;
    let space = a.space.ok_or_else(denied)?;
    let limit = v["limitMiB"]
        .as_i64()
        .filter(|n| (1..=64).contains(n))
        .ok_or_else(bad)? as i32;
    repo::update_limit()
        .bind(limit)
        .bind(space)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"limitMiB":limit})))
}
fn text(v: &Value, limit: usize) -> Result<&str> {
    let s = v
        .as_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or_else(bad)?
        .trim();
    if s.is_empty() || s.encode_utf16().count() > limit {
        return Err(bad());
    }
    Ok(s)
}
async fn types(
    State(app): State<App>,
    h: HeaderMap,
    params: Path<std::collections::HashMap<String, String>>,
    Json(v): Json<Value>,
) -> Result<Response> {
    let mut a = member(&app, &h, true).await?;
    let existing = params.get("id");
    let id = existing
        .cloned()
        .unwrap_or_else(|| format!("type_{}", Uuid::new_v4().simple()));
    let active = v["active"].as_bool().ok_or_else(bad)?;
    let name = text(&v["name"], 80)?;
    let description = text(&v["description"], 500)?;
    let raw = v["terms"]
        .as_array()
        .filter(|s| s.len() <= 30)
        .ok_or_else(bad)?;
    let terms = raw
        .iter()
        .map(|s| text(s, 80).map(str::to_owned))
        .collect::<Result<Vec<_>>>()?;
    if id == "unclassified" && (!active || !terms.is_empty()) {
        return Err(bad());
    }
    let count: i64 = repo::distinct_terms()
        .bind(&terms)
        .fetch_one(&mut *a.tx)
        .await?;
    if count != terms.len() as i64 {
        return Err(bad());
    }

    let row: Value = repo::save_type(
        &mut a,
        existing.is_some(),
        id,
        name,
        description,
        terms,
        active,
    )
    .await?;
    a.tx.commit().await?;
    Ok((
        if existing.is_some() {
            Code::OK
        } else {
            Code::CREATED
        },
        Json(row),
    )
        .into_response())
}
async fn invites(State(app): State<App>, h: HeaderMap, path: MatchedPath) -> Result<Json<Value>> {
    let admin = path.as_str().starts_with("/api/admin/");
    let mut a = member(&app, &h, admin).await?;
    let v = repo::list_invites(&mut a.tx, admin, a.uid).await?;
    Ok(Json(v))
}
async fn lock(a: &mut Account, space: i32) -> Result<()> {
    repo::lock_space(&mut a.tx, space).await?;
    Ok(())
}
async fn invite(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let mut a = member(&app, &h, true).await?;
    let uid = records::id(&v["recipient"])?;
    let space = v["space"]
        .as_i64()
        .filter(|s| (1..=i32::MAX as i64).contains(s))
        .ok_or_else(bad)? as i32;
    if uid == a.uid {
        return Err(bad());
    }
    lock(&mut a, space).await?;
    let result = repo::create_invite(&mut a.tx, uid, a.uid, space).await?;
    if result.rows_affected() == 0 {
        return Err(Error(Code::CONFLICT));
    }
    a.tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn decide(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let admin = path.as_str().starts_with("/api/admin/");
    let mut a = member(&app, &h, admin).await?;
    let accept = v["accept"]
        .as_bool()
        .filter(|v| !admin || !*v)
        .ok_or_else(bad)?;
    let (space, issuer): (i32, Uuid) = repo::find_invite(&mut a.tx, id, a.uid, admin).await?;
    lock(&mut a, space).await?;
    if accept && repo::lock_users(&mut a.tx, a.uid, issuer).await?.len() != 2 {
        return Err(Error(Code::NOT_FOUND));
    }
    repo::remove_invite(&mut a.tx, id, a.uid, admin).await?;
    if accept {
        repo::add_member(&mut a.tx, a.uid, space).await?;
    }
    a.tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}

async fn tokens(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = member(&app, &h, false).await?;
    Ok(Json(repo::list_tokens(&mut a).await?))
}
async fn issue(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    let mut a = member(&app, &h, false).await?;
    repo::lock_tokens()
        .bind(a.uid.to_string())
        .execute(&mut *a.tx)
        .await?;
    if v.get("spaceId").is_some_and(|s| s != &json!(a.space)) {
        return Err(denied());
    }
    let name = text(&v["name"], 64)?;
    let token = format!("cibo_mcp_{}", cloud_auth::nonce());
    if let Some(space) = a.space {
        repo::verify_member(&mut a.tx, a.uid, space).await?;
    }
    repo::prune_tokens(&mut a.tx, a.uid).await?;
    if repo::count_tokens(&mut a.tx, a.uid).await? >= 10 {
        return Err(Error(Code::CONFLICT));
    }
    let mut row: Value =
        repo::insert_token(&mut a, name, &token, v["approveOriginals"] == true).await?;
    a.tx.commit().await?;
    row["token"] = json!(token);
    Ok((Code::CREATED, Json(row)).into_response())
}
async fn revoke(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = member(&app, &h, false).await?;
    repo::revoke_token()
        .bind(id)
        .bind(a.uid)
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
async fn handoff(
    State(app): State<App>,
    h: HeaderMap,
    Json(q): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = member(&app, &h, false).await?;
    let key = q["key"]
        .as_str()
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .ok_or_else(denied)?;
    let v = repo::redeem_handoff()
        .bind(hash(key))
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(v))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/accounts", get(accounts))
        .route("/api/admin/accounts/pending-count", get(pending))
        .route("/api/admin/upload-policy", post(policy))
        .route("/api/admin/document-types", post(types))
        .route("/api/admin/document-types/{id}", post(types))
        .route("/api/admin/team-invites", get(invites).post(invite))
        .route("/api/admin/team-invites/{id}", post(decide))
        .route("/api/team-invites", get(invites))
        .route("/api/team-invites/{id}", post(decide))
        .route("/api/mcp-tokens", get(tokens).post(issue))
        .route("/api/mcp-tokens/{id}", axum::routing::delete(revoke))
        .route("/api/mcp-tokens/handoff", post(handoff))
}

pub(crate) async fn catalog_user(app: &Server, h: &HeaderMap) -> Result<Account> {
    let mut a = member(app, h, false).await?;
    if a.space.is_none() && !repo::catalog_access(&mut a.tx, a.uid).await? {
        return Err(denied());
    }
    Ok(a)
}
