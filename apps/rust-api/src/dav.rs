// WebDAV access is limited to HTTPS origins explicitly configured for this instance.
use super::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, bytes, denied, open, seal, upstream};
use std::collections::BTreeSet;
use url::Url;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Login {
    address: String,
    username: String,
    password: String,
}
#[derive(Deserialize)]
struct Dir {
    #[serde(default)]
    path: String,
}
#[derive(Deserialize)]
#[serde(rename = "log-report")]
struct History {
    #[serde(rename = "log-item", default)]
    rows: Vec<Revision>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Revision {
    #[serde(rename = "version-name")]
    revision: String,
    #[serde(rename = "creator-displayname")]
    author: String,
    date: String,
    comment: Comment,
}
#[derive(Default, Deserialize)]
struct Comment {
    #[serde(rename = "@encoding")]
    encoding: Option<String>,
    #[serde(rename = "$text", default)]
    text: String,
}
#[derive(Deserialize)]
struct Directory {
    #[serde(rename = "response", default)]
    rows: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    href: String,
    #[serde(default)]
    propstat: Vec<Propstat>,
}
#[derive(Deserialize)]
struct Propstat {
    status: String,
    prop: Props,
}
#[derive(Deserialize)]
struct Props {
    resourcetype: Option<Resource>,
    getetag: Option<String>,
    getcontentlength: Option<u64>,
}
#[derive(Deserialize)]
struct Resource {
    collection: Option<()>,
}

pub(super) fn decode(s: &str) -> Result<String> {
    let mut out = Vec::new();
    let mut it = s.bytes();
    while let Some(c) = it.next() {
        if c == b'%' {
            let mut digit = || {
                it.next()
                    .and_then(|v| (v as char).to_digit(16))
                    .ok_or_else(bad)
            };
            out.push((16 * digit()? + digit()?) as u8);
        } else {
            out.push(c)
        }
    }
    let v = String::from_utf8(out).map_err(|_| bad())?;
    if matches!(v.as_str(), "." | "..") || v.chars().any(|c| c.is_control() || "/\\%".contains(c)) {
        return Err(bad());
    }
    Ok(v)
}
fn target(s: &str) -> Result<Url> {
    if s.len() > 2048 || s.chars().any(|c| c.is_control() || c == '\\' || c == ' ') {
        return Err(bad());
    }
    let url = Url::parse(s).map_err(|_| bad())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    repositories::allowed(&url.origin().ascii_serialization(), "SVN")?;
    for part in url.path().split('/') {
        decode(part)?;
    }
    Ok(url)
}
fn context(uid: Uuid, id: Uuid, l: &Login) -> String {
    json!(["personal-svn", uid, id, l.address, l.username]).to_string()
}
fn fixture(url: &Url) -> Option<String> {
    if url.host_str() != Some("svn.example.invalid")
        || env::var("CIBO_STORAGE_MASTER_KEY").ok()? != "63".repeat(32)
    {
        return None;
    }
    let port = env::var("CIBO_DAV_TEST_PORT").ok()?.parse::<u16>().ok()?;
    Some(format!("http://127.0.0.1:{port}{}", url.path()))
}
async fn read(app: &Server, login: &Login, path: Option<&str>, limit: usize) -> Result<Value> {
    read_page(app, login, path, limit, false).await
}
async fn read_page(
    app: &Server,
    login: &Login,
    path: Option<&str>,
    limit: usize,
    listing: bool,
) -> Result<Value> {
    if !web::configured() || env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") {
        return Err(denied());
    }
    let mut url = target(&login.address)?;
    if let Some(s) = path {
        if s.len() > 2048 {
            return Err(bad());
        }
        let mut parts = url.path_segments_mut().map_err(|_| bad())?;
        parts.pop_if_empty();
        if !s.is_empty() {
            for part in s.split('/') {
                if part.is_empty() || part.contains('%') {
                    return Err(bad());
                }
                decode(part)?;
                parts.push(part);
            }
        }
        parts.push("");
    }
    let method = if path.is_some() { "PROPFIND" } else { "REPORT" };
    let mut b = app
        .http
        .request(
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| bad())?,
            fixture(&url).unwrap_or_else(|| url.to_string()),
        )
        .timeout(Duration::from_secs(8))
        .header("content-type", "text/xml; charset=utf-8");
    if !login.username.is_empty() {
        b = b.basic_auth(&login.username, Some(&login.password))
    }
    b = if path.is_some() {
        b.header("depth", "1")
            .body(r#"<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/></D:prop></D:propfind>"#)
    } else {
        b.body(format!(r#"<S:log-report xmlns:S="svn:"><S:end-revision>0</S:end-revision><S:limit>{limit}</S:limit><S:strict-node-history/><S:path/></S:log-report>"#))
    };
    let r = b.send().await?;
    if r.status().as_u16() != if path.is_some() { 207 } else { 200 } {
        return Err(Error(Code::UNPROCESSABLE_ENTITY));
    }
    let xml = String::from_utf8(
        bytes(
            r,
            if path.is_some() {
                1024 * 1024
            } else {
                256 * 1024
            },
        )
        .await?,
    )
    .map_err(|_| upstream())?;
    if xml.contains("<!DOCTYPE") || xml.contains("<!ENTITY") {
        return Err(upstream());
    }
    let expected = if path.is_some() {
        "multistatus"
    } else {
        "log-report"
    };
    let mut parser = quick_xml::Reader::from_str(&xml);
    let mut depth = 0usize;
    let mut seen = false;
    use quick_xml::events::Event;
    loop {
        let event = parser.read_event().map_err(|_| upstream())?;
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                if depth == 0 {
                    if seen || e.local_name().as_ref() != expected.as_bytes() {
                        return Err(upstream());
                    }
                    seen = true;
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                    if depth > 16 {
                        return Err(upstream());
                    }
                }
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or_else(upstream)?,
            Event::Eof => break,
            _ => (),
        }
    }
    if let Some(path) = path {
        let result: Directory = quick_xml::de::from_str(&xml).map_err(|_| upstream())?;
        let mut folders = BTreeSet::new();
        let mut found = false;
        let mut items = Vec::new();
        let mut paths = BTreeSet::new();
        for row in result.rows {
            let Some(prop) = row
                .propstat
                .iter()
                .find(|p| p.status.split_whitespace().nth(1) == Some("200"))
                .map(|p| &p.prop)
            else {
                continue;
            };
            let folder = prop
                .resourcetype
                .as_ref()
                .is_some_and(|r| r.collection.is_some());
            if !listing && !folder {
                continue;
            }
            let child = url.join(row.href.trim()).map_err(|_| upstream())?;
            if child.origin() != url.origin()
                || child.query().is_some()
                || child.fragment().is_some()
            {
                continue;
            }
            if child.path().trim_end_matches('/') == url.path().trim_end_matches('/') {
                found = folder
            } else if let Some(s) = child.path().strip_prefix(url.path()) {
                let s = s.trim_end_matches('/');
                if !s.is_empty() && !s.contains('/') {
                    let part = decode(s)?;
                    if listing {
                        if !paths.insert(part.clone()) || paths.len() > 5000 {
                            return Err(upstream());
                        }
                        let full = if path.is_empty() {
                            part
                        } else {
                            format!("{path}/{part}")
                        };
                        let (version, n) = if folder {
                            ("", 0)
                        } else {
                            (
                                prop.getetag
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .ok_or_else(upstream)?,
                                prop.getcontentlength.ok_or_else(upstream)?,
                            )
                        };
                        items.push(json!({"path":full,"folder":folder,"version":version,"size":n}))
                    } else {
                        folders.insert(part);
                    }
                }
            }
        }
        if !found {
            return Err(upstream());
        }
        if listing {
            return Ok(json!({"items":items}));
        }
        Ok(json!({"path":path,"directories":folders}))
    } else {
        let result: History = quick_xml::de::from_str(&xml).map_err(|_| upstream())?;
        if result.rows.len() > limit {
            return Err(upstream());
        }
        let mut rows = Vec::new();
        for r in result.rows {
            let rev = r.revision.trim();
            if !(1..=19).contains(&rev.len()) || !rev.bytes().all(|b| b.is_ascii_digit()) {
                return Err(upstream());
            }
            let msg = if r.comment.encoding.is_some() {
                String::new()
            } else {
                r.comment.text.chars().take(4096).collect()
            };
            rows.push(json!({"revision":rev,"author":r.author.chars().take(256).collect::<String>(),"date":r.date.chars().take(40).collect::<String>(),"message":msg}))
        }
        Ok(json!({"revisions":rows}))
    }
}
pub async fn connect(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Json(mut login): Json<Login>,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    login.address = target(login.address.trim())?.to_string();
    login.username = login.username.trim().into();
    if login.username.contains(':')
        || login.username.len() > 254
        || login.password.len() > 512
        || login.username.is_empty() != login.password.is_empty()
        || login
            .username
            .chars()
            .chain(login.password.chars())
            .any(char::is_control)
    {
        return Err(bad());
    }
    read(&app, &login, None, 1).await?;
    if path.as_str().ends_with("/test") {
        return Ok(Code::NO_CONTENT.into_response());
    }
    let id = Uuid::new_v4();
    let encrypted = seal(&context(a.uid, id, &login), &login.password)?;
    sqlx::query("INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)").bind(id).bind(a.uid).bind(&login.address).bind(&login.username).bind(encrypted).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok((
        Code::CREATED,
        Json(json!({"id":id,"address":login.address,"username":login.username})),
    )
        .into_response())
}
async fn list(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Path(id): Path<Uuid>,
    Query(q): Query<Dir>,
) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let login = credentials(&mut a, id).await?;
    Ok(Json(
        read(
            &app,
            &login,
            path.as_str()
                .ends_with("/directories")
                .then_some(q.path.as_str()),
            20,
        )
        .await?,
    ))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/svn-commit/{folder}", get(history))
        .route("/api/personal-svn/test", post(connect))
        .route("/api/personal-svn/{id}/directories", get(list))
        .route("/api/personal-svn/{id}/history", post(list))
}

async fn credentials(a: &mut management::Account, id: Uuid) -> Result<Login> {
    let (address,username,encrypted):(String,String,String)=sqlx::query_as("SELECT address,username,sealed_password FROM personal_svn_connection WHERE id=$1 AND account_id=$2 FOR SHARE").bind(id).bind(a.uid).fetch_one(&mut *a.tx).await?;
    let mut login = Login {
        address,
        username,
        password: String::new(),
    };
    login.password = open(&context(a.uid, id, &login), &encrypted)?;
    Ok(login)
}
pub(super) async fn check_dir(
    app: &Server,
    a: &mut management::Account,
    id: Uuid,
    path: &str,
) -> Result<()> {
    let login = credentials(a, id).await?;
    read(app, &login, Some(path), 20).await?;
    Ok(())
}
pub(super) async fn import_list(
    app: &Server,
    a: &mut management::Account,
    id: Uuid,
    path: &str,
) -> Result<Value> {
    let login = credentials(a, id).await?;
    read_page(app, &login, Some(path), 20, true).await
}
pub(super) async fn original(
    app: &Server,
    a: &mut management::Account,
    id: Uuid,
    path: &str,
    version: &str,
) -> Result<reqwest::Response> {
    if !web::configured() || env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") {
        return Err(denied());
    }
    let login = credentials(a, id).await?;
    let mut url = target(&login.address)?;
    url.path_segments_mut()
        .map_err(|_| bad())?
        .pop_if_empty()
        .extend(path.split('/'));
    let mut req = app
        .http
        .get(fixture(&url).unwrap_or_else(|| url.to_string()));
    if !login.username.is_empty() {
        req = req.basic_auth(&login.username, Some(&login.password))
    }
    let response = req.send().await?;
    let etag = response
        .headers()
        .get("etag")
        .ok_or(Error(Code::CONFLICT))?
        .as_bytes();
    let tag = etag.strip_prefix(b"W/").unwrap_or(etag);
    let expected = version.strip_prefix("W/").unwrap_or(version);
    if response.status() != Code::OK
        || tag.is_empty()
        || (tag != expected.as_bytes()
            && tag.iter().map(|c| char::from(*c)).collect::<String>() != expected)
    {
        return Err(Error(Code::CONFLICT));
    }
    Ok(response)
}

pub(super) async fn repository_uuid(
    app: &Server,
    a: &mut management::Account,
    id: Uuid,
    directory: &str,
) -> Result<Uuid> {
    let login = credentials(a, id).await?;
    let mut url = target(&login.address)?;
    repositories::allowed(&url.origin().ascii_serialization(), "SVN_COMMIT")?;
    if !web::configured() || env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") {
        return Err(denied());
    }
    if !directory.is_empty() {
        for s in directory.split('/') {
            if s.is_empty() || s.contains('%') {
                return Err(bad());
            }
            decode(s)?;
        }
        url.path_segments_mut()
            .map_err(|_| bad())?
            .pop_if_empty()
            .extend(directory.split('/'))
            .push("");
    }
    let mut req = app
        .http
        .request(
            reqwest::Method::OPTIONS,
            fixture(&url).unwrap_or_else(|| url.to_string()),
        )
        .timeout(Duration::from_secs(8));
    if !login.username.is_empty() {
        req = req.basic_auth(&login.username, Some(&login.password))
    }
    let response = req.send().await?;
    if !response.status().is_success() {
        return Err(upstream());
    }
    Uuid::try_parse(header(response.headers(), "svn-repository-uuid").ok_or_else(upstream)?)
        .map_err(|_| upstream())
}
async fn history(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let rows:Vec<(Uuid,String,String,bool,bool)>=sqlx::query_as("SELECT c.id,c.username,c.address,c.id=p.connection_id,p.push_create OR p.push_update OR p.push_delete FROM personal_svn_connection c JOIN personal_svn_connection s ON s.address=c.address JOIN svn_folder_policy p ON p.connection_id=s.id WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3").bind(folder).bind(a.space).bind(a.uid).fetch_all(&mut *a.tx).await?;
    let accounts = rows
        .into_iter()
        .map(|(id, username, address, owner, push)| {
            let enabled = push
                && Url::parse(&address).is_ok_and(|url| {
                    repositories::allowed(&url.origin().ascii_serialization(), "SVN_COMMIT").is_ok()
                });
            json!({"id":id,"username":username,"owner":owner,"enabled":enabled})
        })
        .collect::<Vec<_>>();
    let history:Vec<Value>=sqlx::query_scalar(r#"SELECT jsonb_build_object('id',id,'status',status,'message',message,'revision',revision,'created_at',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM svn_commit_review WHERE folder_id=$1 AND space_id=$2 AND actor=$3 ORDER BY created_at DESC LIMIT 20"#).bind(folder).bind(a.space).bind(a.uid).fetch_all(&mut *a.tx).await?;
    Ok(Json(json!({"accounts":accounts,"history":history})))
}
