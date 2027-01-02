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
    let (uid, space, active, is_admin): (Uuid, Option<i32>, bool, bool) = sqlx::query_as(
        "SELECT a.acnt_idntfr,m.doc_space_idntfr,a.acnt_stts_cd='active',a.role_cd='admin'
 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
 LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND
 (m.doc_space_idntfr=s.active_space_idntfr OR (s.active_space_idntfr IS NULL AND m.default_yn))
 WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() FOR SHARE OF a,s",
    )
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
        sqlx::query_scalar(include_str!("sql/accounts_admin.sql"))
            .bind(login::master())
            .fetch_all(&mut *a.tx)
            .await?,
    ))
}
async fn pending(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = member(&app, &h, true).await?;
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM user_acnt WHERE acnt_stts_cd='pending'")
        .fetch_one(&mut *a.tx)
        .await?;
    Ok(Json(json!({"count":n})))
}
async fn policy(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let mut a = member(&app, &h, true).await?;
    let space = a.space.ok_or_else(denied)?;
    let limit = v["limitMiB"]
        .as_i64()
        .filter(|n| (1..=64).contains(n))
        .ok_or_else(bad)? as i32;
    sqlx::query("UPDATE doc_space SET file_upld_lmt_mib=$1 WHERE doc_space_idntfr=$2")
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
    let count:i64=sqlx::query_scalar("SELECT count(DISTINCT lower(regexp_replace(normalize(t,NFC),'[[:space:]]+',' ','g'))) FROM unnest($1::text[]) AS u(t)").bind(&terms).fetch_one(&mut *a.tx).await?;
    if count != terms.len() as i64 {
        return Err(bad());
    }
    let values="normalize($2::text,NFC),normalize($3::text,NFC),ARRAY(SELECT normalize(t,NFC) FROM unnest($4::text[]) AS u(t)),$5";
    let query = if existing.is_some() {
        format!("UPDATE doc_type_def SET (doc_type_nm,doc_type_expln,clsfc_term_list,use_yn)=({values}) WHERE doc_type_cd=$1")
    } else {
        format!("INSERT INTO doc_type_def(doc_type_cd,doc_type_nm,doc_type_expln,clsfc_term_list,use_yn) VALUES($1,{values})")
    };
    let row:Value=sqlx::query_scalar(&format!("{query} RETURNING jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'terms',clsfc_term_list,'active',use_yn)")).bind(id).bind(name).bind(description).bind(terms).bind(active).fetch_one(&mut *a.tx).await?;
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
    let v=sqlx::query_scalar(r#"SELECT jsonb_build_object('invites',ARRAY(
 SELECT jsonb_build_object('id',i.id,'recipient',i.recipient,'name',s.doc_space_nm,'expires_at',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM team_invite i JOIN doc_space s ON s.doc_space_idntfr=i.space_id JOIN user_acnt a ON a.acnt_idntfr=i.issuer
 WHERE i.expires_at>now() AND a.role_cd='admin' AND a.acnt_stts_cd='active' AND ($1 OR i.recipient=$2) ORDER BY i.expires_at),
 'spaces',ARRAY(SELECT jsonb_build_object('id',doc_space_idntfr,'name',doc_space_nm) FROM doc_space WHERE $1 ORDER BY doc_space_idntfr))"#).bind(admin).bind(a.uid).fetch_one(&mut *a.tx).await?;
    Ok(Json(v))
}
async fn lock(a: &mut Account, space: i32) -> Result<()> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(&mut *a.tx)
        .await?;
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
    let result=sqlx::query("INSERT INTO team_invite(id,recipient,issuer,space_id)
 SELECT gen_random_uuid(),$1,$2,$3 WHERE EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$1 AND acnt_stts_cd='active')
 AND NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$3)
 ON CONFLICT(recipient,space_id) DO UPDATE SET id=excluded.id,issuer=excluded.issuer,expires_at=excluded.expires_at")
 .bind(uid).bind(a.uid).bind(space).execute(&mut *a.tx).await?;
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
    let (space, issuer): (i32, Uuid) = sqlx::query_as(
        "SELECT space_id,issuer FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3)",
    )
    .bind(id)
    .bind(a.uid)
    .bind(admin)
    .fetch_one(&mut *a.tx)
    .await?;
    lock(&mut a, space).await?;
    if accept&&sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_stts_cd='active' AND (acnt_idntfr=$1 OR (acnt_idntfr=$2 AND role_cd='admin')) ORDER BY 1 FOR UPDATE").bind(a.uid).bind(issuer).fetch_all(&mut *a.tx).await?.len()!=2{return Err(Error(Code::NOT_FOUND))}
    sqlx::query("DELETE FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3) AND expires_at>clock_timestamp() RETURNING id").bind(id).bind(a.uid).bind(admin).fetch_one(&mut *a.tx).await?;
    if accept {
        sqlx::query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,trash_purge_yn,root_acl_enabled,default_yn) SELECT $1,$2,'viewer',false,true,NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn) ON CONFLICT DO NOTHING").bind(a.uid).bind(space).execute(&mut *a.tx).await?;
    }
    a.tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
const FIELDS: &str = r#"jsonb_build_object('id',tkn_idntfr,'name',tkn_nm,'issued_at',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'expires_at',to_char(coalesce(rfrsh_expry_dt,expry_dt) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'originals',original_read_yn,'oauth',oauth_rsrc_url IS NOT NULL,'personal',doc_space_idntfr IS NULL)"#;
async fn tokens(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = member(&app, &h, false).await?;
    Ok(Json(sqlx::query_scalar(&format!("SELECT {FIELDS} FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND (doc_space_idntfr=$2 OR doc_space_idntfr IS NULL OR personal_mail_yn) AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now() ORDER BY reg_dt DESC")).bind(a.uid).bind(a.space).fetch_all(&mut *a.tx).await?))
}
async fn issue(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    let mut a = member(&app, &h, false).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,93471))")
        .bind(a.uid.to_string())
        .execute(&mut *a.tx)
        .await?;
    if v.get("spaceId").is_some_and(|s| s != &json!(a.space)) {
        return Err(denied());
    }
    let name = text(&v["name"], 64)?;
    let token = format!("cibo_mcp_{}", cloud_auth::nonce());
    if let Some(space) = a.space {
        sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 FOR SHARE").bind(a.uid).bind(space).fetch_one(&mut *a.tx).await?;
    }
    sqlx::query(
        "DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND coalesce(rfrsh_expry_dt,expry_dt)<=now()",
    )
    .bind(a.uid)
    .execute(&mut *a.tx)
    .await?;
    if sqlx::query_scalar::<_, i64>("SELECT count(*) FROM mcp_acs_tkn WHERE acnt_idntfr=$1")
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?
        >= 10
    {
        return Err(Error(Code::CONFLICT));
    }
    let mut row:Value=sqlx::query_scalar(&format!("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,original_read_yn) VALUES($1,$2,$3,$4,$5) RETURNING {FIELDS}")).bind(a.uid).bind(a.space).bind(name).bind(hash(&token)).bind(a.space.is_some() && v["approveOriginals"]==true).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    row["token"] = json!(token);
    Ok((Code::CREATED, Json(row)).into_response())
}
async fn revoke(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = member(&app, &h, false).await?;
    sqlx::query("DELETE FROM mcp_acs_tkn WHERE tkn_idntfr=$1 AND acnt_idntfr=$2 AND (doc_space_idntfr=$3 OR doc_space_idntfr IS NULL OR personal_mail_yn) RETURNING tkn_idntfr").bind(id).bind(a.uid).bind(a.space).fetch_one(&mut *a.tx).await?;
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
    let v=sqlx::query_scalar("DELETE FROM connection_handoff h USING mcp_acs_tkn t WHERE h.digest=$1 AND h.grant_id=t.tkn_idntfr AND t.acnt_idntfr=$2 AND t.oauth_clnt_id='cibo-chatgpt' AND t.pkce_challenge IS NULL AND t.expry_dt>now() AND h.expires_at>now() RETURNING jsonb_build_object('provider',h.provider,'action',h.action)").bind(hash(key)).bind(a.uid).fetch_one(&mut *a.tx).await?;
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
    if a.space.is_none()
        && !sqlx::query_scalar::<_, bool>(
            "SELECT role_cd='admin' FROM user_acnt WHERE acnt_idntfr=$1",
        )
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?
    {
        return Err(denied());
    }
    Ok(a)
}
