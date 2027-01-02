//! Atlas identities and actions never share the production OAuth or MCP stores.
use crate::*;
use axum::{
    response::{Html, Redirect},
    Form,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use cloud_auth::{bad, denied};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
    time::Instant,
};
#[path = "reviewer/tools.rs"]
mod tools;
pub use tools::mcp;
type Fields = HashMap<String, String>;
pub type Store = Mutex<Demo>;
const MAIL: &str = "mcp-review@theaicompany.org";
const HOME: &str = "/api/oauth/reviewer";
const PLANS: [&str; 2] = [
    "Atlas initial plan: Pilot starts 15 March 2027. Duration: two weeks.",
    "Atlas revised plan: Pilot starts 15 March 2027. Duration: three weeks.",
];
struct Session {
    until: Instant,
    files: Vec<Value>,
    actions: HashMap<String, (Instant, Value)>,
}
#[derive(Clone)]
struct Grant {
    owner: String,
    kind: &'static str,
    until: Instant,
    auth: Value,
}
#[derive(Default)]
pub struct Demo {
    sessions: HashMap<String, Session>,
    grants: HashMap<String, Grant>,
    failures: Vec<Instant>,
    requests: Vec<Instant>,
    challenge: Option<(String, String, Instant, u8)>,
}
fn busy() -> Error {
    Error(Code::TOO_MANY_REQUESTS)
}
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
fn unauthorized() -> Error {
    Error(Code::UNAUTHORIZED)
}
fn fresh() -> String {
    format!("demo_{}", cloud_auth::nonce())
}
fn lock(app: &Server) -> MutexGuard<'_, Demo> {
    let mut d = app.demo.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    d.sessions.retain(|_, s| s.until > now);
    d.grants.retain(|_, g| g.until > now);
    d
}
impl Demo {
    fn grant(
        &mut self,
        owner: &str,
        kind: &'static str,
        seconds: u64,
        auth: Value,
    ) -> Result<String> {
        if self.grants.len() >= 4096 {
            return Err(busy());
        }
        let key = fresh();
        self.grants.insert(
            hash(&key),
            Grant {
                owner: owner.into(),
                kind,
                until: Instant::now() + Duration::from_secs(seconds),
                auth,
            },
        );
        Ok(key)
    }
    fn login(&mut self) -> Result<String> {
        if self.sessions.len() >= 64 {
            return Err(busy());
        }
        let key = fresh();
        self.sessions.insert(
            hash(&key),
            Session {
                until: Instant::now() + Duration::from_secs(3600),
                files: vec![],
                actions: HashMap::new(),
            },
        );
        Ok(key)
    }
}
pub fn owner(h: &HeaderMap) -> Option<String> {
    header(h, "cookie")?
        .split(';')
        .find_map(|s| s.trim().strip_prefix("__Host-cibo-review="))
        .map(hash)
}
fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
fn page(title: &str, body: &str) -> Response {
    ([("referrer-policy","strict-origin"),("content-security-policy","default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'")],
        Html(include_str!("atlas.html").replace("${title}",&esc(title)).replace("${body}",body))).into_response()
}
fn cookie(mut r: Response, key: &str) -> Response {
    let age = if key.is_empty() { 0 } else { 7200 };
    r.headers_mut().insert(
        "set-cookie",
        format!("__Host-cibo-review={key}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={age}")
            .parse()
            .unwrap(),
    );
    r
}
fn signin(resume: &str) -> Response {
    let hidden = if resume.is_empty() {
        String::new()
    } else {
        format!("<input type=hidden name=resume value=\"{resume}\">")
    };
    page(
        "Atlas demo",
        &format!(
            r#"<form method=post action="{HOME}/sign-in">{hidden}<label>Username<input name=username required></label><label>Password<input type=password name=password required></label><button>Sign in</button></form>
    <details><summary>Use an email code</summary><form method=post action="{HOME}"><label>Review email<input type=email name=email required></label><button>Send code</button></form></details>
    <form method=post action="{HOME}/logout"><button>Exit demo</button></form>"#
        ),
    )
}
fn consent_page(d: &mut Demo, id: &str, auth: Value) -> Result<Response> {
    let scope = auth["scope"]
        .as_str()
        .unwrap_or("documents:read")
        .to_owned();
    let ticket = d.grant(id, "ticket", 180, auth)?;
    Ok(page(
        "Connect Atlas only",
        &format!(
            r#"<form method=post action="{HOME}/consent"><input type=hidden name=ticket value="{ticket}"><ul><li>{}</li></ul><button>Approve</button><button name=deny value=yes>Decline</button></form>"#,
            esc(&scope).replace(' ', "</li><li>")
        ),
    ))
}
pub fn authorize(app: &Server, id: String, mut auth: Value) -> Result<Response> {
    let scope = auth["scope"].as_str().unwrap_or("documents:read");
    if !matches!(
        auth["client_id"].as_str(),
        Some("cibo-chatgpt" | "cibo-codex")
    ) || scope.len() > 200
        || scope.split(' ').any(|x| {
            !matches!(
                x,
                "documents:read"
                    | "mail:read"
                    | "mail:draft"
                    | "mail:send"
                    | "repository:read"
                    | "repository:write"
                    | "storage:read"
            )
        })
    {
        return Err(denied());
    }
    let normalized = json!(scope);
    auth["scope"] = normalized;
    let mut d = lock(app);
    if !d.sessions.contains_key(&id) {
        return Ok(signin(&d.grant(&id, "resume", 180, auth)?));
    }
    consent_page(&mut d, &id, auth)
}
async fn consent(State(app): State<App>, h: HeaderMap, Form(v): Form<Fields>) -> Result<Response> {
    let mut d = lock(&app);
    let id = owner(&h).ok_or_else(denied)?;
    let key = hash(v.get("ticket").ok_or_else(denied)?);
    let g = d
        .grants
        .get(&key)
        .filter(|g| g.kind == "ticket" && g.owner == id && d.sessions.contains_key(&id))
        .cloned()
        .ok_or_else(denied)?;
    d.grants.remove(&key);
    let mut url =
        url::Url::parse(g.auth["redirect_uri"].as_str().ok_or_else(bad)?).map_err(|_| bad())?;
    url.query_pairs_mut()
        .append_pair("state", g.auth["state"].as_str().ok_or_else(bad)?)
        .append_pair("iss", &cloud_auth::origin());
    if v.contains_key("deny") {
        url.query_pairs_mut().append_pair("error", "access_denied");
    } else {
        url.query_pairs_mut()
            .append_pair("code", &d.grant(&id, "code", 60, g.auth)?);
    }
    Ok(Redirect::to(url.as_str()).into_response())
}
fn scopes(s: &str) -> Vec<&str> {
    let mut v: Vec<_> = s.split(' ').collect();
    v.sort_unstable();
    v
}
pub fn exchange(app: &Server, b: Value) -> Option<Response> {
    let mut d = lock(app);
    let (field, kind) = match b["grant_type"].as_str()? {
        "authorization_code" => ("code", "code"),
        "refresh_token" => ("refresh_token", "refresh"),
        _ => return None,
    };
    let key = hash(b[field].as_str()?);
    let g = d.grants.get(&key)?.clone();
    if g.kind != kind
        || b["client_id"] != g.auth["client_id"]
        || (!b["resource"].is_null()
            && b["resource"] != format!("{}/api/mcp", cloud_auth::origin()))
        || (!b["scope"].is_null()
            && scopes(b["scope"].as_str()?) != scopes(g.auth["scope"].as_str()?))
    {
        return None;
    }
    if kind == "code" {
        let v = b["code_verifier"].as_str()?;
        if b["redirect_uri"] != g.auth["redirect_uri"]
            || !(43..=128).contains(&v.len())
            || !v
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-._~".contains(&c))
            || g.auth["code_challenge"] != URL_SAFE_NO_PAD.encode(Sha256::digest(v.as_bytes()))
        {
            return None;
        }
    }
    let left = d
        .sessions
        .get(&g.owner)?
        .until
        .saturating_duration_since(Instant::now())
        .as_secs();
    if left == 0 || d.grants.len() >= 4095 {
        return None;
    }
    d.grants.remove(&key);
    let ttl = left.min(1800);
    let access = d.grant(&g.owner, "access", ttl, g.auth.clone()).ok()?;
    let refresh = d.grant(&g.owner, "refresh", left, g.auth.clone()).ok()?;
    Some(Json(json!({"token_type":"Bearer","access_token":access,"refresh_token":refresh,"scope":g.auth["scope"],"expires_in":ttl})).into_response())
}
fn workspace(s: &Session, shared: &[Value]) -> Response {
    let mut list = String::new();
    for (route, files) in [("shared", shared), ("files", s.files.as_slice())] {
        for f in files {
            if let (Some(id), Some(name)) = (f["id"].as_str(), f["name"].as_str()) {
                list.push_str(&format!(
                    "<li><a href=\"{HOME}/{route}/{}\">{}</a></li>",
                    esc(id),
                    esc(name)
                ));
            }
        }
    }
    page(
        "Reviewer workspace",
        &format!(
            r#"<p>Signed in to Atlas. Connect Cibo Drive in this browser and approve the Atlas demo only.</p><h2>Atlas team drive</h2>
        <ul><li><a href="/api/reviewer/atlas/0">Atlas initial plan</a></li><li><a href="/api/reviewer/atlas/1">Atlas revised plan</a></li>{list}</ul>
        <p>Use fictional data only. Temporary files are private to this session.</p>
        <form method=post enctype="multipart/form-data" action="{HOME}/files"><label>UTF-8 .txt up to 16 KB ({}/5)<input name=file type=file accept=".txt" required></label><button>Upload to Atlas</button></form>
        <form method=post action="{HOME}/logout"><button>Exit demo</button></form>"#,
            s.files.len()
        ),
    )
}
async fn home(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    let Some(id) = owner(&h).filter(|k| lock(&app).sessions.contains_key(k)) else {
        return Ok(signin(""));
    };
    let shared = storage::reviewer_library(&app).await.unwrap_or_default();
    Ok(workspace(
        lock(&app).sessions.get(&id).ok_or_else(unauthorized)?,
        &shared,
    ))
}
fn signed(d: &mut Demo, auth: Option<Value>) -> Result<Response> {
    let value = d.login()?;
    let id = hash(&value);
    let response = if let Some(auth) = auth {
        consent_page(d, &id, auth)?
    } else {
        workspace(d.sessions.get(&id).ok_or_else(unauthorized)?, &[])
    };
    Ok(cookie(response, &value))
}
async fn password(State(app): State<App>, h: HeaderMap, Form(v): Form<Fields>) -> Result<Response> {
    let mut d = lock(&app);
    d.failures.retain(|t| t.elapsed().as_secs() < 60);
    if d.failures.len() >= 15 {
        return Err(busy());
    }
    let verifier = env::var("CIBO_ATLAS_VERIFIER").unwrap_or_default();
    let password = v.get("password").map(String::as_str).unwrap_or_default();
    #[allow(deprecated)]
    let valid = ring::constant_time::verify_slices_are_equal(
        hash(password).as_bytes(),
        verifier.as_bytes(),
    )
    .is_ok();
    if !valid
        || password.len() < 32
        || v.get("username").map(String::as_str) != Some("atlas-review")
    {
        d.failures.push(Instant::now());
        return Err(denied());
    }
    let auth = if let Some(token) = v.get("resume") {
        let k = hash(token);
        let id = owner(&h).ok_or_else(denied)?;
        if !d
            .grants
            .get(&k)
            .is_some_and(|g| g.kind == "resume" && g.owner == id)
        {
            return Err(denied());
        }
        d.grants.remove(&k).map(|g| g.auth)
    } else {
        None
    };
    signed(&mut d, auth)
}
async fn send_code(State(app): State<App>, Form(v): Form<Fields>) -> Result<Response> {
    use rand::Rng;
    if v.get("email").map(String::as_str) != Some(MAIL) {
        return Err(denied());
    }
    let browser = fresh();
    let code = format!("{:08}", rand::rngs::OsRng.gen_range(0..100000000u32));
    {
        let mut d = lock(&app);
        d.requests.retain(|t| t.elapsed().as_secs() < 3600);
        if d.requests.len() >= 5
            || d.requests
                .last()
                .is_some_and(|t| t.elapsed().as_secs() < 60)
        {
            return Err(busy());
        }
        d.requests.push(Instant::now());
        d.challenge = None;
    }
    delivery::review_code(&app, &code).await?;
    lock(&app).challenge = Some((
        hash(&browser),
        hash(&code),
        Instant::now() + Duration::from_secs(300),
        5,
    ));
    Ok(cookie(
        page(
            "Verification code",
            &format!(
                r#"<form method=post action="{HOME}/verify"><label>Eight-digit code<input name=code maxlength=8 required></label><button>Verify</button></form>"#
            ),
        ),
        &browser,
    ))
}
async fn verify(State(app): State<App>, h: HeaderMap, Form(v): Form<Fields>) -> Result<Response> {
    let mut d = lock(&app);
    let (browser, digest, until, tries) = d.challenge.as_mut().ok_or_else(denied)?;
    if *browser != owner(&h).ok_or_else(denied)? || *until <= Instant::now() || *tries == 0 {
        return Err(denied());
    }
    *tries -= 1;
    if *digest != hash(v.get("code").ok_or_else(denied)?) {
        return Err(denied());
    }
    d.challenge = None;
    signed(&mut d, None)
}
async fn logout(State(app): State<App>, h: HeaderMap) -> Response {
    if let Some(id) = owner(&h) {
        let mut d = lock(&app);
        d.sessions.remove(&id);
        d.grants.retain(|_, g| g.owner != id);
        if d.challenge.as_ref().is_some_and(|x| x.0 == id) {
            d.challenge = None;
        }
    }
    cookie(
        page(
            "Signed out",
            "<a href='/api/oauth/reviewer'>Sign in again</a>",
        ),
        "",
    )
}
async fn plan(Path(id): Path<String>) -> Result<Response> {
    let i = match id.as_str() {
        "0" => 0,
        "1" => 1,
        _ => return Err(missing()),
    };
    Ok(page("Atlas demo", PLANS[i]))
}
fn sample(h: &HeaderMap, body: &[u8]) -> Result<Value> {
    let (kind, boundary) = header(h, "content-type")
        .and_then(|s| s.split_once(';'))
        .ok_or(Error(Code::UNSUPPORTED_MEDIA_TYPE))?;
    if kind.trim() != "multipart/form-data" {
        return Err(Error(Code::UNSUPPORTED_MEDIA_TYPE));
    }
    let boundary = boundary
        .trim()
        .strip_prefix("boundary=")
        .ok_or_else(bad)?
        .trim_matches('"');
    if boundary.is_empty()
        || boundary.len() > 70
        || !boundary
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-.+'_".contains(&c))
    {
        return Err(bad());
    }
    let raw = std::str::from_utf8(body).map_err(|_| bad())?;
    let raw = raw
        .strip_prefix(&format!("--{boundary}\r\n"))
        .ok_or_else(bad)?;
    let raw = raw
        .strip_suffix("\r\n")
        .unwrap_or(raw)
        .strip_suffix(&format!("\r\n--{boundary}--"))
        .ok_or_else(bad)?;
    if raw.contains(&format!("\r\n--{boundary}")) {
        return Err(bad());
    }
    let (meta, text) = raw.split_once("\r\n\r\n").ok_or_else(bad)?;
    let mut lines = meta.split("\r\n");
    let name = lines
        .next()
        .and_then(|s| s.strip_prefix("Content-Disposition: form-data; name=\"file\"; filename=\""))
        .and_then(|s| s.strip_suffix('"'))
        .ok_or_else(bad)?;
    if lines.any(|l| !l.starts_with("Content-Type: ")) {
        return Err(bad());
    }
    let file = json!({"id":Uuid::new_v4(),"name":name,"text":text.trim_start_matches('\u{feff}')});
    if text.len() > 16384 || !storage::valid_item(&file) {
        return Err(bad());
    }
    Ok(file)
}
async fn upload(State(app): State<App>, h: HeaderMap, body: axum::body::Bytes) -> Result<Response> {
    let mut d = lock(&app);
    let s = d
        .sessions
        .get_mut(&owner(&h).ok_or_else(unauthorized)?)
        .ok_or_else(unauthorized)?;
    let file = sample(&h, &body)?;
    if s.files.len() >= 5 || s.files.iter().any(|x| x["name"] == file["name"]) {
        return Err(Error(Code::CONFLICT));
    }
    s.files.push(file);
    Ok(Redirect::to(HOME).into_response())
}
async fn file(
    State(app): State<App>,
    h: HeaderMap,
    Path(key): Path<String>,
    p: axum::extract::MatchedPath,
) -> Result<Response> {
    let id = owner(&h)
        .filter(|k| lock(&app).sessions.contains_key(k))
        .ok_or_else(missing)?;
    let shared = if p.as_str().contains("/shared/") {
        Some(storage::reviewer_library(&app).await?)
    } else {
        None
    };
    let d = lock(&app);
    let s = d.sessions.get(&id).ok_or_else(missing)?;
    let f = shared
        .as_ref()
        .unwrap_or(&s.files)
        .iter()
        .find(|f| f["id"] == key)
        .ok_or_else(missing)?;
    Ok(page(
        f["name"].as_str().ok_or_else(bad)?,
        &format!(
            "<pre>{}</pre><a href='{HOME}'>Back to team drive</a>",
            esc(f["text"].as_str().ok_or_else(bad)?)
        ),
    ))
}
async fn approval(
    State(app): State<App>,
    h: HeaderMap,
    Path(key): Path<String>,
) -> Result<Response> {
    let d = lock(&app);
    let (_, a) = d
        .sessions
        .get(&owner(&h).ok_or_else(missing)?)
        .and_then(|s| s.actions.get(&key))
        .filter(|(t, _)| *t > Instant::now())
        .ok_or_else(missing)?;
    let controls = if a["state"] == "pending" {
        "<form method=post><button name=decision value=yes>Approve simulation</button><button name=decision value=no>Decline</button></form>"
    } else {
        a["state"].as_str().ok_or_else(bad)?
    };
    Ok(page(
        "Simulation only",
        &format!(
            "<pre>{}</pre>{controls}",
            esc(a["preview"].as_str().ok_or_else(bad)?)
        ),
    ))
}
async fn decide(
    State(app): State<App>,
    h: HeaderMap,
    Path(key): Path<String>,
    Form(v): Form<Fields>,
) -> Result<Response> {
    let conflict = || Error(Code::CONFLICT);
    let mut d = lock(&app);
    let (_, a) = d
        .sessions
        .get_mut(&owner(&h).ok_or_else(conflict)?)
        .and_then(|s| s.actions.get_mut(&key))
        .filter(|(t, a)| *t > Instant::now() && a["state"] == "pending")
        .ok_or_else(conflict)?;
    a["state"] = json!(match v.get("decision").map(String::as_str) {
        Some("yes") => "simulated",
        Some("no") => "declined",
        _ => return Err(conflict()),
    });
    Ok(page("Decision recorded", "No external changes were made."))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/oauth/reviewer", get(home).post(send_code))
        .route("/api/oauth/reviewer/sign-in", post(password))
        .route("/api/oauth/reviewer/verify", post(verify))
        .route("/api/oauth/reviewer/consent", post(consent))
        .route("/api/oauth/reviewer/logout", post(logout))
        .route(
            "/api/oauth/reviewer/approval/{id}",
            get(approval).post(decide),
        )
        .route("/api/oauth/reviewer/files/{id}", get(file))
        .route("/api/oauth/reviewer/shared/{id}", get(file))
        .route("/api/reviewer/atlas/{plan}", get(plan))
        .layer(DefaultBodyLimit::max(8192))
        .route(
            "/api/oauth/reviewer/files",
            post(upload).layer(DefaultBodyLimit::max(20480)),
        )
}
