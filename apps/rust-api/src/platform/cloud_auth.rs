use crate::*;
use aes_gcm::{
    aead::{AeadInPlace, KeyInit},
    Aes256Gcm, Nonce, Tag,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use rand::{rngs::OsRng, RngCore};
use url::Url;

pub const GOOGLE: &str = "google";
pub const MS: &str = "onedrive";
const CALLBACK: &str = "/api/personal-drives/callback";
const COOKIE: &str = "cibo_personal_drive_state";
const GOOGLE_READ: &str = "https://www.googleapis.com/auth/drive.readonly";
pub const GOOGLE_APP: &str = "https://www.googleapis.com/auth/drive.file";
pub const GOOGLE_WRITE: &str = "https://www.googleapis.com/auth/drive";
const MS_AUTH: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
pub fn bad() -> Error {
    Error(Code::BAD_REQUEST)
}
pub fn upstream() -> Error {
    Error(Code::BAD_GATEWAY)
}
pub fn denied() -> Error {
    Error(Code::FORBIDDEN)
}
fn unavailable() -> Error {
    Error(Code::SERVICE_UNAVAILABLE)
}
pub fn origin() -> String {
    env::var("CIBO_DRIVE_ORIGIN")
        .or_else(|_| env::var("CIBO_WEB_ORIGIN"))
        .ok()
        .filter(|s| {
            Url::parse(s)
                .is_ok_and(|u| u.scheme() == "https" && u.origin().ascii_serialization() == *s)
        })
        .unwrap_or_else(|| ORIGIN.into())
}
fn mock() -> Option<u16> {
    env::var("CIBO_DRIVE_TEST_PORT")
        .ok()?
        .parse()
        .ok()
        .filter(|p| *p > 0)
}
fn config(p: &str) -> Result<(String, String)> {
    let prefix = match p {
        GOOGLE => "CIBO_GOOGLE_DRIVE",
        MS => "CIBO_ONEDRIVE",
        _ => return Err(bad()),
    };
    if env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") || !web::configured() {
        return Err(unavailable());
    }
    if mock().is_some() {
        if var("CIBO_STORAGE_MASTER_KEY") != "63".repeat(32) || origin() != ORIGIN {
            return Err(unavailable());
        }
        return Ok(("fixture".into(), "fixture-secret".into()));
    }
    if origin() == ORIGIN {
        return Err(unavailable());
    }
    let read = |s: &str| {
        env::var(format!("{prefix}_{s}"))
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or_else(unavailable)
    };
    Ok((read("CLIENT_ID")?, read("CLIENT_SECRET")?))
}
pub fn enabled(p: &str) -> bool {
    if p == "mybox" {
        return mybox::enabled();
    }
    config(p).is_ok()
}
pub fn endpoint(url: &str) -> String {
    if let Some(port) = mock() {
        format!(
            "http://127.0.0.1:{port}/{}",
            url.trim_start_matches("https://")
        )
    } else {
        url.into()
    }
}
fn cipher() -> Result<Aes256Gcm> {
    let s = env::var("CIBO_STORAGE_MASTER_KEY").map_err(|_| unavailable())?;
    if s.len() != 64 || !s.is_ascii() {
        return Err(unavailable());
    }
    let mut k = [0; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).map_err(|_| unavailable())?
    }
    Ok(Aes256Gcm::new((&k).into()))
}
// Node stores IV || tag || ciphertext, authenticating the JSON tuple of owner and resource.
pub fn seal(aad: &str, s: &str) -> Result<String> {
    seal_json(aad, &json!(s))
}
pub fn seal_json(aad: &str, s: &Value) -> Result<String> {
    let mut bytes = serde_json::to_vec(s).map_err(|_| bad())?;
    let mut iv = [0; 12];
    OsRng.fill_bytes(&mut iv);
    let tag = cipher()?
        .encrypt_in_place_detached(Nonce::from_slice(&iv), aad.as_bytes(), &mut bytes)
        .map_err(|_| denied())?;
    Ok(STANDARD.encode([&iv[..], &tag[..], &bytes].concat()))
}
pub fn open(aad: &str, s: &str) -> Result<String> {
    open_json(aad, s)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(denied)
}
pub fn open_json(aad: &str, s: &str) -> Result<Value> {
    let b = STANDARD.decode(s).map_err(|_| denied())?;
    if b.len() < 28 {
        return Err(denied());
    }
    let mut bytes = b[28..].to_vec();
    cipher()?
        .decrypt_in_place_detached(
            Nonce::from_slice(&b[..12]),
            aad.as_bytes(),
            &mut bytes,
            Tag::from_slice(&b[12..28]),
        )
        .map_err(|_| denied())?;
    serde_json::from_slice(&bytes).map_err(|_| denied())
}
pub fn context(p: &str, uid: Uuid, id: Uuid) -> String {
    json!(["personal-drive", p, uid, id]).to_string()
}
pub fn nonce() -> String {
    let mut n = [0; 32];
    OsRng.fill_bytes(&mut n);
    URL_SAFE_NO_PAD.encode(n)
}
fn redirect(p: &str) -> String {
    format!(
        "{}{CALLBACK}{}",
        origin(),
        if p == GOOGLE { "/google" } else { "" }
    )
}
fn scope(p: &str, w: bool) -> &'static str {
    match (p, w) {
        (GOOGLE, true) => GOOGLE_WRITE,
        (GOOGLE, false) => GOOGLE_READ,
        (_, true) => "offline_access https://graph.microsoft.com/Files.ReadWrite",
        _ => "offline_access https://graph.microsoft.com/Files.Read",
    }
}
pub fn writable(p: &str, t: &Value) -> bool {
    if p == GOOGLE {
        t["scope"] == GOOGLE_WRITE
    } else {
        t["scope"]
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .any(|s| {
                matches!(
                    s,
                    "Files.ReadWrite" | "https://graph.microsoft.com/Files.ReadWrite"
                )
            })
    }
}
pub async fn bytes(mut r: reqwest::Response, max: usize) -> Result<Vec<u8>> {
    if !r.status().is_success() {
        return Err(Error(match r.status().as_u16() {
            401 | 403 => Code::FORBIDDEN,
            404 => Code::NOT_FOUND,
            409 | 412 => Code::CONFLICT,
            429 => Code::TOO_MANY_REQUESTS,
            _ => Code::BAD_GATEWAY,
        }));
    }
    let mut v = Vec::new();
    while let Some(b) = r.chunk().await? {
        if v.len() + b.len() > max {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        v.extend_from_slice(&b)
    }
    Ok(v)
}
pub async fn request(b: reqwest::RequestBuilder) -> Result<Value> {
    let r = b.timeout(Duration::from_secs(25)).send().await?;
    serde_json::from_slice(&bytes(r, 4 * 1024 * 1024).await?).map_err(|_| upstream())
}
pub fn string(v: &Value) -> Result<&str> {
    v.as_str().filter(|s| !s.is_empty()).ok_or_else(upstream)
}
fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
async fn exchange(
    app: &Server,
    p: &str,
    w: bool,
    grant: &str,
    verifier: Option<&str>,
    app_files: bool,
) -> Result<Value> {
    let (client, secret) = config(p)?;
    let url = if p == GOOGLE {
        "https://oauth2.googleapis.com/token".into()
    } else {
        format!("{MS_AUTH}/token")
    };
    let body = {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("client_id", &client)
            .append_pair("client_secret", &secret);
        if p == MS {
            form.append_pair("scope", scope(p, w));
        }
        if let Some(pkce) = verifier {
            form.append_pair("grant_type", "authorization_code")
                .append_pair("code", grant)
                .append_pair("code_verifier", pkce)
                .append_pair("redirect_uri", &redirect(p));
        } else {
            form.append_pair("grant_type", "refresh_token")
                .append_pair("refresh_token", grant);
        }
        form.finish()
    };
    let v = request(
        app.http
            .post(endpoint(&url))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(body),
    )
    .await?;
    let expected = if app_files { GOOGLE_APP } else { scope(p, w) };
    let granted = v["scope"].as_str().unwrap_or(expected);
    if (p == GOOGLE && granted != expected) || (p == MS && !graph_scope(granted, w)) {
        return Err(denied());
    }
    let refresh = v["refresh_token"]
        .as_str()
        .or_else(|| verifier.is_none().then_some(grant))
        .filter(|s| !s.is_empty())
        .ok_or_else(denied)?;
    let seconds = v["expires_in"]
        .as_i64()
        .filter(|n| (1..=86400).contains(n))
        .ok_or_else(upstream)?;
    let mut t = json!({"access":string(&v["access_token"])?,"refresh":refresh,"expiresAt":now()+seconds*1000,"scope":granted});
    if let Some(n) = v["refresh_token_expires_in"]
        .as_i64()
        .filter(|n| (1..=315360000).contains(n))
    {
        t["refreshExpiresAt"] = json!(now() + n * 1000);
    }
    if writable(p, &t) != w {
        return Err(denied());
    }
    Ok(t)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    provider: String,
    #[serde(default)]
    write: bool,
    #[serde(default, rename = "appFiles")]
    app_files: bool,
}
async fn start(State(app): State<App>, h: HeaderMap, Json(input): Json<Start>) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let p = input.provider.as_str();
    let (client, _) = config(p)?;
    if input.app_files && (p != GOOGLE || input.write) {
        return Err(bad());
    }
    let state = format!(
        "{}{}",
        if input.app_files {
            "app031_"
        } else {
            "regular"
        },
        &nonce()[7..]
    );
    let verifier = nonce();
    let mut url = Url::parse(&if p == GOOGLE {
        "https://accounts.google.com/o/oauth2/v2/auth".into()
    } else {
        format!("{MS_AUTH}/authorize")
    })
    .map_err(|_| bad())?;
    url.query_pairs_mut()
        .append_pair("client_id", &client)
        .append_pair("redirect_uri", &redirect(p))
        .append_pair("state", &state)
        .append_pair(
            "scope",
            if input.app_files {
                GOOGLE_APP
            } else {
                scope(p, input.write)
            },
        )
        .append_pair("response_type", "code")
        .append_pair("code_challenge_method", "S256")
        .append_pair(
            "code_challenge",
            &URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())),
        );
    if p == GOOGLE {
        url.query_pairs_mut()
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent");
    }
    sqlx::query("DELETE FROM personal_drive_oauth WHERE session_hash=$1 OR expires_at<=now()")
        .bind(cookie(&h)?)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO personal_drive_oauth(state_hash,account_id,session_hash,verifier,expires_at,provider,request_write) VALUES($1,$2,$3,$4,now()+interval '10 minutes',$5,$6)").bind(hash(&state)).bind(a.uid).bind(cookie(&h)?).bind(verifier).bind(p).bind(input.write).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    let secure = if origin() == ORIGIN { "" } else { "; Secure" };
    Ok((
        [(
            "set-cookie",
            format!(
                "{COOKIE}={state}; Path={CALLBACK}; Max-Age=600; HttpOnly; SameSite=Lax{secure}"
            ),
        )],
        Json(json!({"url":url.as_str()})),
    )
        .into_response())
}
#[derive(Deserialize)]
struct Callback {
    #[serde(default)]
    state: String,
    code: Option<String>,
    error: Option<String>,
}
async fn finish(app: &Server, p: &str, q: Callback) -> Result<&'static str> {
    let (uid,session,v,w):(Uuid,String,String,bool)=sqlx::query_as("DELETE FROM personal_drive_oauth WHERE state_hash=$1 AND provider=$2 AND expires_at>now() AND upgrade_drive IS NULL AND renewal_drive IS NULL RETURNING account_id,session_hash,verifier,request_write")
 .bind(hash(&q.state)).bind(p).fetch_one(&app.pool).await?;
    if q.error.as_deref() == Some("access_denied") {
        return Ok("denied");
    }
    let code = q
        .code
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(bad)?;
    let active="SELECT a.acnt_idntfr FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.acnt_idntfr=$2 AND s.expry_dt>now() AND a.acnt_stts_cd='active' FOR UPDATE";
    sqlx::query(active)
        .bind(&session)
        .bind(uid)
        .fetch_one(&app.pool)
        .await?;
    let app_files = p == GOOGLE && q.state.starts_with("app031_");
    let mut t = exchange(app, p, w, &code, Some(&v), app_files).await?;
    let identity = request(
        app.http
            .get(endpoint(if p == GOOGLE {
                "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)"
            } else {
                "https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType"
            }))
            .bearer_auth(string(&t["access"])?),
    )
    .await?;
    let key = if p == GOOGLE {
        string(&identity["user"]["permissionId"])?
    } else if identity["driveType"] == "personal" {
        string(&identity["id"])?
    } else {
        return Err(denied());
    };
    let id = Uuid::new_v4();
    let mut tx = app.pool.begin().await?;
    sqlx::query(active)
        .bind(session)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?;
    if app_files {
        let root=request(app.http.post(endpoint("https://www.googleapis.com/drive/v3/files?fields=id")).bearer_auth(string(&t["access"])?).header("content-type","application/json").body(json!({"name":"Cibo Drive · ChatGPT","mimeType":"application/vnd.google-apps.folder","appProperties":{"cibo":id}}).to_string())).await?;
        t["appRoot"] = json!(string(&root["id"])?);
    }
    sqlx::query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,provider_identity_hash,credential_expires_at,auth_checked_at)
 SELECT $1,$2,$3,$4,$5,to_timestamp($6::float8/1000),now() WHERE (SELECT count(*) FROM personal_drive_connection WHERE account_id=$2)<8 RETURNING id")
 .bind(id).bind(uid).bind(p).bind(seal(&context(p,uid,id),&t.to_string())?).bind(hash(key)).bind(t["refreshExpiresAt"].as_f64()).fetch_one(&mut *tx).await?;
    if app_files {
        sqlx::query("UPDATE personal_drive_connection SET root_id=$2,root_name='Cibo Drive · ChatGPT' WHERE id=$1").bind(id).bind(string(&t["appRoot"])?).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok("connected")
}
async fn callback(
    State(app): State<App>,
    h: HeaderMap,
    uri: axum::http::Uri,
    Query(q): Query<Callback>,
) -> Result<Response> {
    let p = if uri.path().ends_with("/google") {
        GOOGLE
    } else {
        MS
    };
    let suffix = if p == GOOGLE {
        "&driveProvider=google"
    } else {
        ""
    };
    if q.state.len() != 43
        || !header(&h, "cookie").is_some_and(|s| {
            s.split(';').any(|c| {
                c.trim().strip_prefix("cibo_personal_drive_state=") == Some(q.state.as_str())
            })
        })
    {
        let url = format!("{}/?personalDrive=failed{suffix}", origin());
        return Ok(axum::response::Redirect::to(&url).into_response());
    }
    let result = finish(&app, p, q).await.unwrap_or("failed");
    Ok((
        Code::SEE_OTHER,
        [
            (
                "location",
                format!("{}/?personalDrive={result}{suffix}", origin()),
            ),
            (
                "set-cookie",
                format!("{COOKIE}=; Path={CALLBACK}; Max-Age=0; HttpOnly; SameSite=Lax"),
            ),
            ("referrer-policy", "no-referrer".into()),
        ],
    )
        .into_response())
}
pub async fn token(
    app: &Server,
    a: &mut management::Account,
    id: Uuid,
    p: &str,
) -> Result<(Value, Vec<Value>, String)> {
    config(p)?;
    let (mut sealed,roots,identity):(String,Value,String)=sqlx::query_as("SELECT sealed_token,CASE WHEN root_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots END,provider_identity_hash FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND NOT reauth_required AND (credential_expires_at IS NULL OR credential_expires_at>now()) AND provider_identity_hash IS NOT NULL FOR UPDATE")
 .bind(id).bind(a.uid).bind(p).fetch_one(&mut *a.tx).await?;
    let aad = context(p, a.uid, id);
    let mut t: Value = serde_json::from_str(&open(&aad, &sealed)?).map_err(|_| denied())?;
    if p == GOOGLE && !matches!(t["scope"].as_str(), Some(GOOGLE_READ | GOOGLE_WRITE)) {
        return Err(denied());
    }
    if t["expiresAt"].as_i64().unwrap_or(0) <= now() + 60000 {
        t = exchange(app, p, writable(p, &t), string(&t["refresh"])?, None, false).await?;
        sealed = seal(&aad, &t.to_string())?;
        sqlx::query("UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=coalesce(to_timestamp($3::float8/1000),credential_expires_at) WHERE id=$1").bind(id).bind(sealed).bind(t["refreshExpiresAt"].as_f64()).execute(&mut *a.tx).await?;
    }
    Ok((
        t,
        serde_json::from_value(roots).map_err(|_| upstream())?,
        identity,
    ))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-drives/start", post(start))
        .route("/api/personal-drives/callback", get(callback))
        .route("/api/personal-drives/callback/google", get(callback))
}

fn graph_scope(granted: &str, write: bool) -> bool {
    let expected = if write {
        "Files.ReadWrite"
    } else {
        "Files.Read"
    };
    let mut found = false;
    for part in granted.split_whitespace() {
        if part == "offline_access" {
            continue;
        }
        if part
            .strip_prefix("https://graph.microsoft.com/")
            .unwrap_or(part)
            != expected
        {
            return false;
        }
        found = true;
    }
    found
}
#[test]
fn graph_grants() {
    assert!(graph_scope(scope(MS, true), true));
    assert!(graph_scope("Files.Read", false));
    for value in [
        "",
        "offline_access",
        "Files.ReadWrite",
        "Files.Read Mail.Send",
        "Files.Read.All",
    ] {
        assert!(!graph_scope(value, false))
    }
}

// Operator-only diagnostic. No listener, account mutation, file query, or token output.
pub(crate) async fn probe_google(app: &Server, email: &str) -> Result<bool> {
    if mock().is_some()
        || origin() == ORIGIN
        || env::var_os("CIBO_FIXTURE").is_some()
        || email.is_empty()
    {
        return Err(denied());
    }
    config(GOOGLE)?;
    let mut tx = app.pool.begin().await?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *tx)
        .await?;
    let rows:Vec<(Uuid,Uuid,String,Option<String>,bool)>=sqlx::query_as("SELECT a.acnt_idntfr,d.id,d.sealed_token,d.provider_identity_hash,d.root_id IS NOT NULL FROM user_acnt a JOIN personal_drive_connection d ON d.account_id=a.acnt_idntfr WHERE lower(a.user_eml_addr)=lower($1) AND a.acnt_stts_cd='active' AND d.provider='google' AND NOT d.reauth_required AND (d.credential_expires_at IS NULL OR d.credential_expires_at>now()) LIMIT 2").bind(email).fetch_all(&mut *tx).await?;
    tx.rollback().await?;
    let [(uid, id, sealed, identity, root)] = rows.as_slice() else {
        return Err(Error(Code::CONFLICT));
    };
    let identity = identity.as_ref().ok_or_else(denied)?;
    let mut token: Value =
        serde_json::from_str(&open(&context(GOOGLE, *uid, *id), sealed)?).map_err(|_| denied())?;
    if !matches!(token["scope"].as_str(), Some(GOOGLE_READ | GOOGLE_WRITE)) {
        return Err(denied());
    }
    if token["expiresAt"].as_i64().unwrap_or(0) <= now() + 60000 {
        token = exchange(
            app,
            GOOGLE,
            writable(GOOGLE, &token),
            string(&token["refresh"])?,
            None,
            false,
        )
        .await?;
    }
    let about = request(
        app.http
            .get("https://www.googleapis.com/drive/v3/about?fields=user(permissionId)")
            .bearer_auth(string(&token["access"])?),
    )
    .await?;
    if hash(string(&about["user"]["permissionId"])?) != *identity {
        return Err(denied());
    }
    Ok(*root)
}

pub(crate) async fn app_token(app: &Server, a: &mut Actor, id: Uuid) -> Result<(String, String)> {
    let (sealed,root):(String,String)=sqlx::query_as("SELECT sealed_token,root_id FROM personal_drive_connection WHERE account_id=$1 AND id=$2 AND provider='google' AND root_id IS NOT NULL AND NOT reauth_required AND (credential_expires_at IS NULL OR credential_expires_at>now()) FOR UPDATE")
        .bind(a.uid).bind(id).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let aad = context(GOOGLE, a.uid, id);
    let mut token: Value = serde_json::from_str(&open(&aad, &sealed)?).map_err(|_| denied())?;
    if token["scope"] != GOOGLE_APP || token["appRoot"] != root {
        return Err(denied());
    }
    if token["expiresAt"].as_i64().unwrap_or(0) <= now() + 60000 {
        token = exchange(app, GOOGLE, false, string(&token["refresh"])?, None, true).await?;
        token["appRoot"] = json!(root);
        sqlx::query("UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=coalesce(to_timestamp($3::float8/1000),credential_expires_at) WHERE id=$1").bind(id).bind(seal(&aad,&token.to_string())?).bind(token["refreshExpiresAt"].as_f64()).execute(&mut *a.tx).await?;
    }
    Ok((root, string(&token["access"])?.into()))
}
