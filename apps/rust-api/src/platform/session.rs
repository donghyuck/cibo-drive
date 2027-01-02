use super::*;

pub(crate) fn var(k: &str) -> String {
    env::var(k).expect(k)
}
pub(crate) fn header<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k)?.to_str().ok()
}
pub(crate) fn hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}
pub(crate) fn cookie(h: &HeaderMap) -> Result<String> {
    header(h, "cookie")
        .and_then(|v| {
            v.split(';')
                .find_map(|s| s.trim().strip_prefix("cibo_session="))
        })
        .filter(|s| !s.is_empty())
        .map(hash)
        .ok_or(Error(Code::UNAUTHORIZED))
}
pub(crate) async fn actor(app: &Server, h: &HeaderMap, mcp: bool) -> Result<Actor> {
    resource_actor(app, h, mcp, false).await
}
pub(crate) async fn resource_actor(
    app: &Server,
    h: &HeaderMap,
    mcp: bool,
    knowledge: bool,
) -> Result<Actor> {
    let mut tx = app.pool.begin().await?;
    let mut resource = None;
    let (sql, key) = if mcp {
        let token = header(h, "authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| {
                (s.starts_with("cibo_mcp_") && s.len() == 52)
                    || (s.starts_with("cibo_oauth_") && s.len() == 54)
            })
            .ok_or(Error(Code::UNAUTHORIZED))?;
        if knowledge {
            if !token.starts_with("cibo_oauth_") {
                return Err(Error(Code::UNAUTHORIZED));
            }
            resource = Some(format!("{}/api/knowledge-mcp", cloud_auth::origin()));
            ("SELECT acnt_idntfr,doc_space_idntfr FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND expry_dt>now() AND pkce_challenge IS NULL AND oauth_clnt_id='cibo-knowledge' AND oauth_rsrc_url=$2 AND NOT original_read_yn AND NOT wrt_aprv_yn AND NOT edit_aprv_yn AND NOT trash_aprv_yn",hash(&format!("{}/api/knowledge-mcp\n{token}",cloud_auth::origin())))
        } else if token.starts_with("cibo_oauth_") {
            resource = Some(format!("{}/api/mcp", cloud_auth::origin()));
            ("SELECT t.acnt_idntfr,t.doc_space_idntfr FROM mcp_acs_tkn t WHERE t.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.oauth_clnt_id IS NOT NULL AND t.oauth_clnt_id<>'cibo-knowledge' AND t.oauth_rsrc_url=$2",hash(&format!("{}/api/mcp\n{token}",cloud_auth::origin())))
        } else {
            ("SELECT t.acnt_idntfr,t.doc_space_idntfr FROM mcp_acs_tkn t WHERE t.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.oauth_clnt_id IS NULL",hash(token))
        }
    } else {
        ("SELECT s.acnt_idntfr,coalesce(s.active_space_idntfr,(SELECT doc_space_idntfr FROM doc_space_acs_authrt m WHERE m.acnt_idntfr=s.acnt_idntfr AND m.default_yn)) FROM lgn_ssn s WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now()",cookie(h)?)
    };
    let mut lookup = sqlx::query_as(sql).bind(&key);
    if let Some(url) = resource {
        lookup = lookup.bind(url)
    }
    let (uid, space): (Uuid, Option<i32>) = lookup
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let space = space.ok_or(Error(Code::FORBIDDEN))?;
    if h.contains_key("x-cibo-team") && header(h, "x-cibo-team") != Some(space.to_string().as_str())
    {
        return Err(Error(Code::FORBIDDEN));
    }
    let scoped:bool=sqlx::query_scalar("SELECT m.root_acl_enabled FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr) WHERE a.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'")
        .bind(uid).bind(space).fetch_optional(&mut *tx).await?.ok_or(Error(Code::FORBIDDEN))?;
    let (scopes, originals) = if mcp {
        sqlx::query_as::<_,(Option<Vec<String>>,bool)>("SELECT service_scopes, original_read_yn FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND doc_space_idntfr=$3 AND expry_dt>now() AND pkce_challenge IS NULL")
          .bind(&key).bind(uid).bind(space).fetch_one(&mut *tx).await?
    } else {
        (None, false)
    };
    if scoped {
        sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT set_config('cibo.drive_actor',$1,true),set_config('cibo.drive_space',$2,true)",
        )
        .bind(uid.to_string())
        .bind(space.to_string())
        .execute(&mut *tx)
        .await?;
    }
    Ok(Actor {
        uid,
        space,
        tx,
        digest: key,
        scopes,
        originals,
    })
}
pub(crate) async fn me(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let info: Value = sqlx::query_scalar(include_str!("sql/me.sql"))
        .bind(a.uid)
        .bind(a.space)
        .bind(cookie(&h)?)
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(info))
}
pub(crate) async fn logout(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    if let Ok(digest) = cookie(&h) {
        sqlx::query("DELETE FROM lgn_ssn WHERE ssn_tkn_sha256=$1")
            .bind(digest)
            .execute(&app.pool)
            .await?;
    }
    Ok((
        Code::NO_CONTENT,
        [(
            "set-cookie",
            "cibo_session=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict",
        )],
    )
        .into_response())
}
pub(crate) async fn guard(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if matches!(req.method().as_str(), "POST" | "PATCH" | "DELETE" | "PUT")
        && (!matches!(
            req.uri().path(),
            "/api/mcp"
                | "/api/knowledge-mcp"
                | "/api/mcp-uploads"
                | "/api/mybox-transfer"
                | "/api/oauth/token"
                | "/api/oauth/register"
        ) || req.headers().contains_key("origin"))
        && header(req.headers(), "origin") != Some(cloud_auth::origin().as_str())
    {
        return Code::FORBIDDEN.into_response();
    }
    // Reject missing web sessions before parsing bodies or query parameters.
    // The handler still validates expiry, user status and resource permissions.
    let path = req.uri().path();
    let public = path == "/api/oauth/reviewer"
        || path.starts_with("/api/oauth/reviewer/")
        || path.starts_with("/api/reviewer/atlas/")
        || matches!(
            path,
            "/api/config"
                | "/api/login"
                | "/api/logout"
                | "/api/mcp"
                | "/api/knowledge-mcp"
                | "/api/mcp-downloads"
                | "/api/mcp-uploads"
                | "/api/mybox-transfer"
                | "/api/oauth/register"
                | "/api/oauth/authorize"
                | "/api/oauth/token"
                | "/api/shared/view"
                | "/api/shared/download"
                | "/api/personal-drives/callback"
                | "/api/personal-drives/callback/google"
        );
    let mut r = if path.starts_with("/api/") && !public && cookie(req.headers()).is_err() {
        Error(Code::UNAUTHORIZED).into_response()
    } else {
        next.run(req).await
    };
    r.headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    r
}
