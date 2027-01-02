// MYBOX credentials stay on the API origin. Signed transfer URLs never get a bearer token.
use crate::*;
use axum::{body::Bytes, extract::MatchedPath, http::Method};
use cloud_auth::{bad, bytes, context, endpoint, open, request, seal, string, upstream};
use management::Account;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;
const MAX: usize = 16 * 1024 * 1024;
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
fn stale() -> Error {
    Error(Code::CONFLICT)
}
pub fn enabled() -> bool {
    web::configured() && env::var("CIBO_STORAGE_BINDING_MODE").as_deref() != Ok("recovery")
}
fn resource(s: &str) -> Result<&str> {
    if s.is_empty()
        || s.len() > 512
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_+=/-".contains(&b))
    {
        return Err(missing());
    }
    Ok(s)
}
fn segment(s: &str) -> Result<String> {
    Ok(resource(s)?
        .replace('+', "%2B")
        .replace('/', "%2F")
        .replace('=', "%3D"))
}
fn name(s: &str) -> Result<&str> {
    if s.len() > 800
        || s.encode_utf16().count() > 200
        || matches!(s.trim(), "" | "." | "..")
        || s.chars().any(|c| c.is_control() || "/\\".contains(c))
    {
        return Err(bad());
    }
    Ok(s.trim())
}
fn transfer(s: &str) -> Result<String> {
    let u = url::Url::parse(s).map_err(|_| upstream())?;
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || !u.host_str().is_some_and(|h| {
            [".naver.com", ".naver.net", ".pstatic.net"]
                .iter()
                .any(|d| h.ends_with(d))
        })
    {
        return Err(upstream());
    }
    Ok(endpoint(u.as_str()))
}
fn reserve(id: Uuid) -> Result<()> {
    static WINDOWS: LazyLock<Mutex<HashMap<Uuid, Vec<Instant>>>> = LazyLock::new(Default::default);
    let mut w = WINDOWS.lock().map_err(|_| upstream())?;
    w.retain(|_, times| {
        times.retain(|t| t.elapsed().as_secs() < 60);
        !times.is_empty()
    });
    let times = w.entry(id).or_default();
    if times.len() >= 30 {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    times.push(Instant::now());
    Ok(())
}
fn entry(v: &Value) -> Result<Value> {
    let id = resource(string(&v["resourceId"])?)?;
    let parent = v["parentId"].as_str().ok_or_else(upstream)?;
    let name = string(&v["name"])?;
    let folder = match v["type"].as_str() {
        Some("folder") => true,
        Some("file") => false,
        _ => return Err(upstream()),
    };
    let size = if folder { None } else { v["size"].as_u64() };
    let (mime, kind) = match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "pdf" => ("application/pdf", "pdf"),
        "docx" => (
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "docx",
        ),
        "jpg" | "jpeg" => ("image/jpeg", "image"),
        "png" => ("image/png", "image"),
        "webp" => ("image/webp", "image"),
        "gif" => ("image/gif", "image"),
        "txt" | "md" | "csv" => ("text/plain", "text"),
        _ => ("application/octet-stream", ""),
    };
    let preview = size
        .filter(|n| !kind.is_empty() && *n <= if kind == "text" { 1048576 } else { MAX as u64 })
        .map(|_| kind);
    Ok(
        json!({"id":id,"parentId":parent,"name":name,"folder":folder,"size":size,"createdAt":v["createdAt"].as_str(),"modifiedAt":v["modifiedAt"].as_str(),"mimeType":mime,"preview":preview}),
    )
}
struct Remote<'a> {
    app: &'a Server,
    token: String,
}
impl Remote<'_> {
    fn req(&self, path: &str, method: Method) -> reqwest::RequestBuilder {
        self.app
            .http
            .request(
                method,
                endpoint(&format!("https://open-api.mybox.naver.com/v1/{path}")),
            )
            .bearer_auth(&self.token)
    }
    async fn get(&self, id: &str) -> Result<Value> {
        let v = entry(
            &request(self.req(&format!("drive/resources/{}", segment(id)?), Method::GET)).await?,
        )?;
        if v["id"] != id {
            return Err(missing());
        }
        Ok(v)
    }
    async fn trail(&self, root: &str, id: &str) -> Result<Value> {
        let file = self.get(id).await?;
        let mut f = &file;
        let mut parent;
        let mut seen = HashSet::new();
        for _ in 0..64 {
            let key = string(&f["id"])?;
            if key == root {
                return if f["folder"] == true {
                    Ok(file)
                } else {
                    Err(missing())
                };
            }
            if !seen.insert(key.to_owned()) {
                break;
            }
            parent = self.get(string(&f["parentId"])?).await?;
            if parent["folder"] != true {
                break;
            }
            f = &parent;
        }
        Err(missing())
    }
    async fn list(
        &self,
        folder: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<(Vec<Value>, Value)> {
        let path = match folder {
            Some(id) => format!("drive/folders/{}/resources", segment(id)?),
            None => "drive/resources".into(),
        };
        let mut req = self.req(&path, Method::GET).query(&[("count", "200")]);
        if let Some(c) = cursor {
            req = req.query(&[("cursor", c)])
        }
        let v = request(req).await?;
        let mut items = vec![];
        if let Some(rows) = v.get("resources") {
            for r in rows
                .as_array()
                .filter(|a| a.len() <= 200)
                .ok_or_else(upstream)?
            {
                let f = entry(r)?;
                if folder.is_some_and(|s| f["parentId"] != s) {
                    return Err(upstream());
                }
                items.push(f);
            }
        }
        Ok((items, v["responseMetaData"]["nextCursor"].clone()))
    }
    async fn search(
        &self,
        root: &str,
        q: &str,
        cursor: Option<&str>,
    ) -> Result<(Vec<Value>, Value)> {
        let (top, _) = self.list(None, None).await?;
        let stop = top.first().ok_or_else(missing)?["parentId"]
            .as_str()
            .ok_or_else(missing)?;
        let mut path = vec![];
        let mut id = root.to_owned();
        loop {
            if path.len() >= 64 {
                return Err(missing());
            }
            let f = self.get(&id).await?;
            if f["folder"] != true {
                return Err(missing());
            }
            path.push(string(&f["name"])?.to_owned());
            if f["parentId"] == stop {
                break;
            }
            id = string(&f["parentId"])?.to_owned();
        }
        path.reverse();
        let mut req = self.req("search/resources/files", Method::GET).query(&[
            ("q", q),
            ("parentPath", &format!("/{}/", path.join("/"))),
            ("count", "20"),
        ]);
        if let Some(c) = cursor {
            req = req.query(&[("cursor", c)])
        }
        let v = request(req).await?;
        let mut out = vec![];
        if let Some(rows) = v.get("resources") {
            for row in rows
                .as_array()
                .filter(|a| a.len() <= 20)
                .ok_or_else(upstream)?
            {
                match self.trail(root, string(&row["resourceId"])?).await {
                    Ok(f) if f["folder"] == false => out.push(f),
                    Ok(_) | Err(Error(Code::NOT_FOUND)) => {}
                    Err(e) => return Err(e),
                }
            }
        }
        Ok((out, v["responseMetaData"]["nextCursor"].clone()))
    }
}
pub async fn list(a: &mut Account) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar(include_str!("sql/box-list.sql"))
        .bind(a.uid)
        .bind(a.space)
        .fetch_all(&mut *a.tx)
        .await?)
}
async fn finish(mut a: Account, id: Uuid, code: Code) -> Result<Response> {
    let row = list(&mut a)
        .await?
        .into_iter()
        .find(|r| r["id"] == json!(id))
        .ok_or_else(missing)?;
    a.tx.commit().await?;
    Ok((code, Json(row)).into_response())
}
async fn expiry(a: &mut Account, v: &Value, new: bool) -> Result<Option<String>> {
    if v.is_null() || v == "" {
        return Ok(None);
    }
    let s = v
        .as_str()
        .filter(|s| {
            s.len() <= 40
                && s.as_bytes().get(10) == Some(&b'T')
                && (s.ends_with('Z') || s.get(11..).is_some_and(|s| s.contains(['+', '-'])))
        })
        .ok_or_else(bad)?;
    let future = sqlx::query_scalar::<_, bool>("SELECT $1::text::timestamptz>clock_timestamp()")
        .bind(s)
        .fetch_one(&mut *a.tx)
        .await
        .map_err(|_| bad())?;
    if new && !future {
        return Err(bad());
    }
    Ok(Some(s.to_owned()))
}
fn revision(v: &Value) -> Result<i32> {
    v["revision"]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .ok_or_else(bad)
}
async fn connect(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    if !web::configured() {
        return Err(Error(Code::SERVICE_UNAVAILABLE));
    }
    if !enabled() {
        return Err(missing());
    }
    let token = v["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| (8..=4096).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(bad)?;
    let remote = Remote {
        app: &app,
        token: token.to_owned(),
    };
    let check = request(remote.req("drive/storage", Method::GET)).await?;
    if !check["quotaBytes"].is_number() {
        return Err(upstream());
    }
    let until = expiry(&mut a, &v["expiresAt"], true).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,857129))")
        .bind(a.uid.to_string())
        .execute(&mut *a.tx)
        .await?;
    if let Some(renew) = v.get("renew") {
        if v.get("replace").is_some() || v["confirmLinkedFolders"] != true {
            return Err(bad());
        }
        let id = records::id(renew)?;
        let prior = list(&mut a)
            .await?
            .into_iter()
            .find(|r| r["id"] == *renew)
            .ok_or_else(stale)?;
        if revision(&v)? != revision(&prior)? {
            return Err(stale());
        }
        for r in prior["roots"]
            .as_array()
            .filter(|rs| !rs.is_empty())
            .ok_or_else(stale)?
        {
            if remote.get(string(&r["id"])?).await?["folder"] != true {
                return Err(missing());
            }
        }
        let n=sqlx::query("UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=$3::text::timestamptz,credential_revision=credential_revision+1,reauth_required=false,auth_checked_at=now(),mybox_revision=mybox_revision+1 WHERE id=$1 AND provider='mybox' AND account_id=$4 AND mybox_revision=$5").bind(id).bind(seal(&context("mybox",a.uid,id),token)?).bind(until).bind(a.uid).bind(revision(&v)?).execute(&mut *a.tx).await?;
        if n.rows_affected() != 1 {
            return Err(stale());
        }
        return finish(a, id, Code::OK).await;
    }
    if let Some(replace) = v.get("replace") {
        let result=sqlx::query("DELETE FROM personal_drive_connection WHERE account_id=$1 AND id=$2 AND provider='mybox' AND mybox_revision=$3").bind(a.uid).bind(records::id(replace)?).bind(revision(&v)?).execute(&mut *a.tx).await?;
        if result.rows_affected() != 1 {
            return Err(stale());
        }
    }
    let id = Uuid::new_v4();
    let n=sqlx::query("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,credential_expires_at,auth_checked_at) SELECT $1,$2,'mybox',$3,$4::text::timestamptz,now() WHERE (SELECT count(*) FROM personal_drive_connection WHERE account_id=$2)<8").bind(id).bind(a.uid).bind(seal(&context("mybox",a.uid,id),token)?).bind(until).execute(&mut *a.tx).await?;
    if n.rows_affected() != 1 {
        return Err(stale());
    }
    finish(a, id, Code::CREATED).await
}
fn stamp(f: &Value) -> String {
    json!([f["name"], f["size"], f["modifiedAt"], f["parentId"]]).to_string()
}
fn version(id: Uuid, rev: i32, root: &str, f: &Value) -> String {
    format!(
        "\"{}\"",
        hash(&json!([id, rev, root, f["id"], f["folder"], stamp(f)]).to_string())
    )
}
async fn check(a: &mut Account, id: Uuid, rev: i32) -> Result<()> {
    sqlx::query("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox' AND mybox_revision=$3 FOR SHARE").bind(id).bind(a.uid).bind(rev).fetch_optional(&mut *a.tx).await?.ok_or_else(stale)?;
    Ok(())
}
async fn handle(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    method: Method,
    Path(id): Path<Uuid>,
    Query(q): Query<HashMap<String, String>>,
    data: Bytes,
) -> Result<Response> {
    operation(
        app,
        h,
        path.as_str().rsplit('/').next().ok_or_else(bad)?,
        method,
        id,
        q,
        data,
    )
    .await
}
pub(crate) async fn operation(
    app: App,
    h: HeaderMap,
    op: &str,
    method: Method,
    id: Uuid,
    q: HashMap<String, String>,
    data: Bytes,
) -> Result<Response> {
    let a = management::member(&app, &h, false).await?;
    with_account(app, h, DriveRequest {op, method, id, q, data}, a, None).await
}
struct DriveRequest<'a> {
    op: &'a str,
    method: Method,
    id: Uuid,
    q: HashMap<String, String>,
    data: Bytes,

}
async fn with_account(
    app: App,
    h: HeaderMap,
    input: DriveRequest<'_>,
    mut a: Account,
    expected: Option<String>,
) -> Result<Response> {
    let DriveRequest { op, method, id, q, data } = input;
    if !enabled() {
        return Err(missing());
    }
    let binary = matches!(op, "upload" | "replace");
    let v: Value = if binary {
        if data.is_empty()
            || data.len() > MAX
            || header(&h, "content-type") != Some("application/octet-stream")
        {
            return Err(bad());
        }
        Value::Null
    } else if data.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&data).map_err(|_| bad())?
    };
    let (sealed,rev,mut grants):(String,i32,Value)=sqlx::query_as("SELECT sealed_token,mybox_revision,mybox_grants FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox'").bind(id).bind(a.uid).fetch_optional(&mut *a.tx).await?.ok_or_else(missing)?;
    let row = list(&mut a)
        .await?
        .into_iter()
        .find(|r| r["id"] == json!(id))
        .ok_or_else(missing)?;
    if revision(&row)? != rev {
        return Err(stale());
    }
    if op == "expiry" {
        let until = expiry(&mut a, &v["expiresAt"], false).await?;
        let n=sqlx::query("UPDATE personal_drive_connection SET credential_expires_at=$3::text::timestamptz WHERE id=$1 AND account_id=$2 AND provider='mybox' AND mybox_revision=$4").bind(id).bind(a.uid).bind(until).bind(revision(&v)?).execute(&mut *a.tx).await?;
        if n.rows_affected() != 1 {
            return Err(missing());
        }
        return finish(a, id, Code::OK).await;
    }
    let remote = Remote {
        app: &app,
        token: open(&context("mybox", a.uid, id), &sealed)?,
    };
    let mut roots = row["roots"].as_array().ok_or_else(upstream)?.clone();
    let arg = |k: &str| q.get(k).map(String::as_str).ok_or_else(missing);
    let linked = |s: &str| roots.iter().any(|r| r["id"] == s);
    if op == "access" || op == "root" {
        let gs = grants.as_array_mut().ok_or_else(upstream)?;
        if op == "access" {
            let key = v["root"].as_str().ok_or_else(bad)?;
            if !linked(key) {
                return Err(missing());
            }
            if revision(&v)? != rev {
                return Err(stale());
            }
            if v.as_object().unwrap().keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "revision" | "read" | "readOriginal" | "root" | "create"
                )
            }) || !v["create"].is_boolean()
                || !v["read"].is_boolean()
                || v.get("readOriginal").is_some_and(|s| !s.is_boolean())
            {
                return Err(bad());
            }
            gs.retain(|g| g["space"] != json!(a.space) || g["root"] != key);
            if v["read"] == true {
                gs.push(json!({"space":a.space,"root":key,"create":v["create"],"readOriginal":v["readOriginal"]==true}))
            }
        } else if method == Method::DELETE {
            let key = arg("root")?;
            if !linked(key) {
                return Err(missing());
            }
            roots.retain(|r| r["id"] != key);
            gs.retain(|g| g["root"] != key);
        } else {
            let f = remote
                .get(v["folder"].as_str().ok_or_else(missing)?)
                .await?;
            if f["folder"] != true || linked(string(&f["id"])?) {
                return Err(bad());
            }
            let next = json!({"id":f["id"],"name":f["name"]});
            if let Some(old) = v.get("replace") {
                let slot = roots
                    .iter_mut()
                    .find(|r| r["id"] == *old)
                    .ok_or_else(missing)?;
                *slot = next;
                gs.retain(|g| g["root"] != *old);
            } else {
                roots.push(next)
            }
            if roots.len() > 8 {
                return Err(stale());
            }
        }
        let first = roots.first();
        let n=sqlx::query("UPDATE personal_drive_connection SET root_id=$3,root_name=$4,additional_roots=$5,mybox_grants=$6,mybox_revision=mybox_revision+1 WHERE id=$1 AND account_id=$2 AND mybox_revision=$7 AND provider='mybox'").bind(id).bind(a.uid).bind(first.and_then(|f|f["id"].as_str())).bind(first.and_then(|f|f["name"].as_str())).bind(json!(roots.iter().skip(1).collect::<Vec<_>>())).bind(grants).bind(rev).execute(&mut *a.tx).await?;
        if n.rows_affected() != 1 {
            return Err(stale());
        }
        return finish(a, id, Code::OK).await;
    }
    let picker = op == "folder" && method == Method::GET && arg("select").ok() == Some("1");
    let root = if picker { "" } else { resource(arg("root")?)? };
    if !picker && !linked(root) {
        return Err(missing());
    }
    if method == Method::GET && matches!(op, "folder" | "search") {
        let cursor = arg("cursor").ok().filter(|s| !s.is_empty());
        if cursor.is_some_and(|s| s.len() > 2048) {
            return Err(bad());
        }
        let folder = arg("folder").ok().or((!picker).then_some(root));
        let mut current = Value::Null;
        let (mut items, cursor) = if op == "search" {
            let term = arg("q").map_err(|_| bad())?.trim();
            if term.is_empty() || term.encode_utf16().count() > 150 {
                return Err(bad());
            }
            reserve(id)?;
            remote.search(root, term, cursor).await?
        } else {
            current = match folder {
                None => json!({"id":"","name":"MYBOX","folder":true,"parentId":null}),
                Some(f) if picker => remote.get(f).await?,
                Some(f) => remote.trail(root, f).await?,
            };
            if current["folder"] != true {
                return Err(missing());
            }
            remote.list(folder, cursor).await?
        };
        if picker {
            items.retain(|f| f["folder"] == true)
        } else {
            for f in &mut items {
                if !linked(string(&f["id"])?) {
                    f["trashVersion"] = json!(version(id, rev, root, f))
                }
            }
            if op == "folder" && a.space.is_some() {
                let ids = items
                    .iter()
                    .filter_map(|f| f["id"].as_str())
                    .collect::<Vec<_>>();
                let labels:Vec<(String,Uuid)>=sqlx::query_as("SELECT a.item_id,a.label_id FROM personal_item_label a JOIN drive_label l ON l.id=a.label_id WHERE l.space_id=$1 AND a.drive_id=$2 AND a.item_id=ANY($3::text[])").bind(a.space).bind(id).bind(ids).fetch_all(&mut *a.tx).await?;
                for (item, label) in labels {
                    if let Some(f) = items.iter_mut().find(|f| f["id"] == item) {
                        if f["labelIds"].is_null() {
                            f["labelIds"] = json!([])
                        }
                        f["labelIds"].as_array_mut().unwrap().push(json!(label));
                    }
                }
            }
        }
        check(&mut a, id, rev).await?;
        let parent = if folder.is_none() || folder == Some(root) {
            Value::Null
        } else {
            current["parentId"].clone()
        };
        return Ok(Json(if op=="search"{json!({"results":items,"failures":[],"cursor":cursor})}else{json!({"entries":items,"cursor":cursor,"current":current,"parentId":parent,"svnBlocked":true})}).into_response());
    }
    if matches!(op, "open" | "download" | "preview" | "copy-meta") {
        let item = arg("item")?;
        let file = remote.trail(root, item).await?;
        if file["folder"] == true {
            return Err(missing());
        }
        if expected.as_ref().is_some_and(|e| *e != stamp(&file)) {
            return Err(stale());
        }
        if op == "copy-meta" {
            check(&mut a, id, rev).await?;
            return Ok(Json(file).into_response());
        }
        let size = file["size"]
            .as_u64()
            .filter(|n| *n <= MAX as u64)
            .ok_or(Error(Code::PAYLOAD_TOO_LARGE))? as usize;
        let url = request(remote.req(
            &format!("drive/files/{}/download", segment(item)?),
            Method::GET,
        ))
        .await?;
        let raw = bytes(
            app.http
                .get(transfer(string(&url["downloadUrl"])?)?)
                .send()
                .await?,
            size,
        )
        .await?;
        if raw.len() != size {
            return Err(upstream());
        }
        if stamp(&file) != stamp(&remote.trail(root, item).await?) {
            return Err(stale());
        }
        check(&mut a, id, rev).await?;
        let inline = op == "preview" && file["preview"].is_string();
        let disposition = if inline { "inline" } else { "attachment" };
        let mime = if inline {
            string(&file["mimeType"])?
        } else {
            "application/octet-stream"
        };
        let encoded: String = string(&file["name"])?
            .bytes()
            .map(|b| format!("%{b:02X}"))
            .collect();
        return Ok(Response::builder()
            .header("content-type", mime)
            .header(
                "content-disposition",
                format!("{disposition}; filename*=UTF-8''{encoded}"),
            )
            .header("x-content-type-options", "nosniff")
            .header("content-security-policy", "default-src 'none'; sandbox")
            .body(Body::from(raw))
            .unwrap());
    }
    let creating = matches!(op, "folders" | "upload");
    let mut item = "";
    let mut file = Value::Null;
    if !creating {
        item = resource(arg("item")?)?;
        if linked(item) {
            return Err(bad());
        }
        file = remote.trail(root, item).await?;
        if header(&h, "if-match") != Some(version(id, rev, root, &file).as_str()) {
            return Err(stale());
        }
        if op != "file-change" && file["folder"] != json!(op == "folder") {
            return Err(bad());
        }
    }
    if binary || creating {
        let (parent, filename) = match op {
            "folders" => (
                v["parent"].as_str().ok_or_else(missing)?,
                name(v["name"].as_str().ok_or_else(bad)?)?,
            ),
            "upload" => (arg("folder")?, name(arg("name").map_err(|_| bad())?)?),
            _ => {
                if arg("name").ok() != file["name"].as_str() {
                    return Err(bad());
                }
                (string(&file["parentId"])?, name(string(&file["name"])?)?)
            }
        };
        let destination = remote.trail(root, parent).await?;
        if expected.as_ref().is_some_and(|e| *e != stamp(&destination)) {
            return Err(stale());
        }
        if destination["folder"] != true {
            return Err(missing());
        }
        if binary {
            let result=request(remote.req("drive/files",Method::POST).json(&json!({"parentId":parent,"fileName":filename,"fileSize":data.len(),"isOverwrite":!creating}))).await?;
            let url = transfer(string(&result["uploadUrl"])?)?;
            if remote.trail(root, parent).await?["folder"] != true
                || !creating && stamp(&file) != stamp(&remote.trail(root, item).await?)
            {
                return Err(stale());
            }
            check(&mut a, id, rev).await?;
            let boundary = Uuid::new_v4().simple().to_string();
            let safe = filename.replace('"', "%22");
            let mut body=format!("--{boundary}\r\nContent-Disposition: form-data; name=\"Filedata\"; filename=\"{safe}\"\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
            body.extend_from_slice(&data);
            body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
            bytes(
                app.http
                    .post(url)
                    .header(
                        "content-type",
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(body)
                    .send()
                    .await?,
                1048576,
            )
            .await?;
        } else {
            check(&mut a, id, rev).await?;
            request(
                remote
                    .req("drive/folders", Method::POST)
                    .json(&json!({"folderName":filename,"parentId":parent})),
            )
            .await?;
        }
        if creating {
            return Ok((
                Code::CREATED,
                Json(json!({"created":true,"name":filename,"parent":parent})),
            )
                .into_response());
        }
    } else if op == "file-change" {
        let next = name(v["name"].as_str().ok_or_else(bad)?)?;
        check(&mut a, id, rev).await?;
        if file["name"] != next {
            request(
                remote
                    .req(
                        &format!("drive/resources/{}/rename", segment(item)?),
                        Method::POST,
                    )
                    .json(&json!({"name":next})),
            )
            .await?;
        }
    } else {
        if op == "folder" {
            for other in &roots {
                let mut p = string(&other["id"])?.to_owned();
                if p == root {
                    continue;
                }
                let mut seen = HashSet::new();
                while !p.is_empty() && p != root && p != "0" {
                    if p == item || seen.len() >= 64 || !seen.insert(p.clone()) {
                        return Err(bad());
                    }
                    let next = remote.get(&p).await?["parentId"]
                        .as_str()
                        .ok_or_else(missing)?
                        .to_owned();
                    if p == next {
                        break;
                    }
                    p = next;
                }
            }
            if stamp(&remote.trail(root, item).await?) != stamp(&file) {
                return Err(stale());
            }
        }
        check(&mut a, id, rev).await?;
        bytes(
            remote
                .req(
                    &format!("drive/resources/{}", segment(item)?),
                    Method::DELETE,
                )
                .send()
                .await?,
            1048576,
        )
        .await?;
    }
    Ok(Json(json!({"id":item})).into_response())
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-drives/mybox", post(connect))
        .route(
            "/api/personal-drives/mybox/{id}/root",
            post(handle).delete(handle),
        )
        .route(
            "/api/personal-drives/mybox/{id}/folder",
            get(handle).delete(handle),
        )
        .route("/api/personal-drives/mybox/{id}/access", post(handle))
        .route("/api/personal-drives/mybox/{id}/expiry", post(handle))
        .route(
            "/api/personal-drives/mybox/{id}/file",
            axum::routing::delete(handle),
        )
        .route("/api/personal-drives/mybox/{id}/file-change", post(handle))
        .route(
            "/api/personal-drives/mybox/{id}/replace",
            post(handle).layer(DefaultBodyLimit::max(MAX)),
        )
        .route(
            "/api/personal-drives/mybox/{id}/upload",
            post(handle).layer(DefaultBodyLimit::max(MAX)),
        )
        .route("/api/personal-drives/mybox/{id}/folders", post(handle))
        .route("/api/personal-drives/mybox/{id}/search", get(handle))
        .route("/api/personal-drives/mybox/{id}/open", get(handle))
        .route("/api/personal-drives/mybox/{id}/preview", get(handle))
        .route("/api/personal-drives/mybox/{id}/download", get(handle))
}

struct Ticket {
    uid: Uuid,
    space: i32,
    digest: String,
    drive: Uuid,
    root: String,
    item: String,
    upload: Option<(String, usize, String)>,
    created: Instant,
    revision: i32,
    stamp: String,
}
static TICKETS: LazyLock<Mutex<HashMap<String, Ticket>>> = LazyLock::new(Default::default);

impl Ticket {
    fn live(&self) -> bool {
        self.created.elapsed() < Duration::from_secs(120)
    }
    async fn authorize(&self, tx: &mut Tx) -> Result<(i32, String)> {
        if !enabled() {
            return Err(missing());
        }
        sqlx::query_as("SELECT d.mybox_revision,d.sealed_token FROM personal_drive_connection d
        JOIN mcp_acs_tkn t ON t.acnt_idntfr=d.account_id
        JOIN user_acnt a ON a.acnt_idntfr=t.acnt_idntfr
        JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
        WHERE d.id=$1 AND d.account_id=$2 AND t.doc_space_idntfr=$3 AND t.tkn_sha256=$4
        AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND a.acnt_stts_cd='active'
        AND d.provider='mybox' AND NOT d.reauth_required AND (d.credential_expires_at IS NULL OR d.credential_expires_at>now())
        AND (NOT $6 OR t.wrt_aprv_yn)
        AND (t.service_scopes IS NULL OR ('storage:read'=ANY(t.service_scopes) AND (NOT $6 OR 'storage:write'=ANY(t.service_scopes))))
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(d.mybox_grants) g WHERE (g->>'space')::int=$3 AND g->>'root'=$5 AND (g->>(CASE WHEN $6 THEN 'create' ELSE 'readOriginal' END))::boolean)
        FOR SHARE OF d,t,a,m").bind(self.drive).bind(self.uid).bind(self.space).bind(&self.digest).bind(&self.root).bind(self.upload.is_some()).fetch_optional(&mut **tx).await?.ok_or_else(cloud_auth::denied)
    }
}
pub(crate) async fn issue(app: &App, a: &mut Actor, v: &Value, write: bool) -> Result<Value> {
    let upload = if write {
        let n = v["size"]
            .as_u64()
            .filter(|n| (1..=MAX as u64).contains(n))
            .ok_or_else(bad)?;
        let sha = v["sha256"]
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .ok_or_else(bad)?;
        Some((
            name(string(&v["name"])?)?.to_owned(),
            n as usize,
            sha.to_owned(),
        ))
    } else {
        None
    };
    let mut t = Ticket {
        uid: a.uid,
        space: a.space,
        digest: a.digest.clone(),
        drive: records::id(&v["drive"])?,
        root: resource(string(&v["root"])?)?.to_owned(),
        item: resource(string(&v[if write { "parent" } else { "item" }])?)?.to_owned(),
        upload,
        created: Instant::now(),
        revision: 0,
        stamp: String::new(),
    };
    let (rev, sealed) = t.authorize(&mut a.tx).await?;
    let remote = Remote {
        app,
        token: open(&context("mybox", a.uid, t.drive), &sealed)?,
    };
    let f = remote.trail(&t.root, &t.item).await?;
    if f["folder"] != write {
        return Err(missing());
    }
    if !write && f["size"].as_u64().is_none_or(|n| n > MAX as u64) {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    t.revision = rev;
    t.stamp = stamp(&f);
    let mut map = TICKETS.lock().map_err(|_| upstream())?;
    map.retain(|_, t| t.live());
    if map.len() >= 500 || map.values().filter(|x| x.digest == a.digest).count() >= 10 {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    let token = cloud_auth::nonce();
    map.insert(hash(&token), t);
    Ok(
        json!({"url":format!("{}/api/mybox-transfer",cloud_auth::origin()),"method":if write{"PUT"}else{"GET"},"transferToken":token,"expiresInSeconds":120}),
    )
}
pub(crate) async fn redeem(
    State(app): State<App>,
    h: HeaderMap,
    method: Method,
    body: Body,
) -> Result<Response> {
    use cloud_auth::denied;
    if h.contains_key("origin") && header(&h, "origin") != Some(cloud_auth::origin().as_str()) {
        return Err(denied());
    }
    let token = header(&h, "authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| s.len() == 43)
        .ok_or_else(denied)?;
    let key = hash(token);
    let t = {
        let mut map = TICKETS.lock().map_err(|_| upstream())?;
        let t = map.get(&key).ok_or_else(denied)?;
        if !t.live()
            || method
                != if t.upload.is_some() {
                    Method::PUT
                } else {
                    Method::GET
                }
        {
            return Err(denied());
        }
        map.remove(&key).ok_or_else(denied)?
    };
    let limit = app.clone();
    let _slot = limit
        .uploads
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let mut q = HashMap::from([("root".to_string(), t.root.clone())]);
    let (op, data) = if let Some((name, n, sha)) = &t.upload {
        if header(&h, "content-type") != Some("application/octet-stream") {
            return Err(bad());
        }
        let data = timeout(Duration::from_secs(30), axum::body::to_bytes(body, *n))
            .await
            .map_err(|_| bad())?
            .map_err(|_| bad())?;
        if data.len() != *n || format!("{:x}", Sha256::digest(&data)) != *sha {
            return Err(bad());
        }
        q.insert("folder".into(), t.item.clone());
        q.insert("name".into(), name.clone());
        ("upload", data)
    } else {
        q.insert("item".into(), t.item.clone());
        ("download", Bytes::new())
    };
    let mut a = Account {
        uid: t.uid,
        space: Some(t.space),
        tx: app.pool.begin().await?,
    };
    if !t.live() || t.authorize(&mut a.tx).await?.0 != t.revision {
        return Err(denied());
    }
    let mut response = with_account(app, h, DriveRequest {op, method, id: t.drive, q, data}, a, Some(t.stamp)).await?;
    response
        .headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    Ok(response)
}

pub(crate) async fn folders(a: &mut Actor, label: Option<Uuid>) -> Result<Vec<Value>> {
    if !enabled() {
        return Ok(vec![]);
    }
    let space = label.map(|_| a.space);
    Ok(sqlx::query_scalar("SELECT jsonb_build_object('drive',d.id,'root',r->>'id','name',r->>'name','create',g->'create','readOriginal',coalesce(g->'readOriginal','false'::jsonb))
        FROM personal_drive_connection d CROSS JOIN LATERAL jsonb_array_elements(d.mybox_grants) g
        CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots) r
        WHERE d.account_id=$1 AND d.provider='mybox' AND d.root_id IS NOT NULL AND NOT d.reauth_required
          AND (d.credential_expires_at IS NULL OR d.credential_expires_at>clock_timestamp())
          AND (g->>'space')::int IS NOT DISTINCT FROM $2 AND g->>'root'=r->>'id'
          AND ($3::uuid IS NULL OR EXISTS(SELECT FROM personal_item_label l JOIN drive_label b ON b.id=l.label_id WHERE b.space_id=$2 AND l.drive_id=d.id AND l.item_id=r->>'id' AND b.id=$3))
        ORDER BY d.created_at,d.id").bind(a.uid).bind(space).bind(label).fetch_all(&mut *a.tx).await?)
}

async fn reader<'a>(app: &'a Server, a: &mut Actor, id: Uuid) -> Result<Remote<'a>> {
    let sealed:String=sqlx::query_scalar("SELECT sealed_token FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox' AND NOT reauth_required AND (credential_expires_at IS NULL OR credential_expires_at>now()) FOR SHARE")
        .bind(id).bind(a.uid).fetch_optional(&mut *a.tx).await?.ok_or_else(missing)?;
    Ok(Remote {
        app,
        token: open(&context("mybox", a.uid, id), &sealed)?,
    })
}
impl Remote<'_> {
    async fn original(&self, root: &str, id: &str, max: usize) -> Result<(String, Vec<u8>)> {
        let f = self.trail(root, id).await?;
        let n = f["size"]
            .as_u64()
            .filter(|n| *n <= max as u64 && f["folder"] == false)
            .ok_or_else(bad)? as usize;
        let url = request(self.req(
            &format!("drive/files/{}/download", segment(id)?),
            Method::GET,
        ))
        .await?;
        let raw = bytes(
            self.app
                .http
                .get(transfer(string(&url["downloadUrl"])?)?)
                .send()
                .await?,
            n,
        )
        .await?;
        if n != raw.len() || stamp(&self.trail(root, id).await?) != stamp(&f) {
            return Err(stale());
        }
        Ok((string(&f["name"])?.into(), raw))
    }
    async fn named(&self, root: &str, name: &str) -> Result<Option<Value>> {
        use unicode_normalization::UnicodeNormalization;
        let mut cursor = Value::Null;
        for _ in 0..10 {
            let (rows, next) = self.list(Some(root), cursor.as_str()).await?;
            for row in rows {
                if string(&row["name"])?.nfc().eq(name.nfc()) {
                    return Ok(Some(row));
                }
            }
            if !next.is_string() {
                return Ok(None);
            }
            cursor = next;
        }
        Err(stale())
    }
}

pub(crate) async fn personal(
    app: &Server,
    a: &mut Actor,
    id: Uuid,
    root: &str,
    op: &str,
    args: &Value,
    filename: &str,
) -> Result<Value> {
    let remote = reader(app, a, id).await?;
    let grant = folders(a, None)
        .await?
        .into_iter()
        .find(|g| g["drive"] == json!(id) && g["root"] == root)
        .ok_or_else(missing)?;
    if remote.trail(root, root).await?["folder"] != true {
        return Err(missing());
    }
    if op == "list_personal_app_files" {
        let (items, cursor) = remote.list(Some(root), None).await?;
        let files: Vec<_> = items
            .iter()
            .filter(|v| v["folder"] == false)
            .map(|v| json!({"id":v["id"],"name":v["name"],"size":v["size"]}))
            .collect();
        app_files::check(a, false).await?;
        return Ok(json!({"files":files,"more":cursor.is_string()}));
    }
    if grant["readOriginal"] != true {
        return Err(missing());
    }
    if op == "read_personal_app_file" {
        let file = string(&args["file"])?;
        let (name, raw) = remote.original(root, file, 8 * 1024 * 1024).await?;
        app_files::check(a, false).await?;
        return Ok(app_files::digest(
            file,
            &name,
            &raw,
            args["expectedSha256"].as_str(),
        ));
    }
    if grant["create"] != true || op != "save_personal_attachment" {
        return Err(missing());
    }
    let filename = name(filename)?;
    if remote.named(root, filename).await?.is_some() {
        return Err(stale());
    }
    let data = app_files::attachment(app, args, filename).await?;
    let sha = format!("{:x}", Sha256::digest(&data));
    let result = request(remote.req("drive/files", Method::POST).json(
        &json!({"parentId":root,"fileName":filename,"fileSize":data.len(),"isOverwrite":false}),
    ))
    .await?;
    let url = transfer(string(&result["uploadUrl"])?)?;
    let boundary = cloud_auth::nonce();
    let safe = filename.replace('"', "%22");
    let mut body=format!("--{boundary}\r\nContent-Disposition: form-data; name=\"Filedata\"; filename=\"{safe}\"\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
    body.extend_from_slice(&data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    app_files::check(a, true).await?;
    bytes(
        app.http
            .post(url)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body)
            .send()
            .await?,
        1048576,
    )
    .await?;
    let verify: Result<Value> = async {
        app_files::check(a, false).await?;
        let row = remote.named(root, filename).await?.ok_or_else(missing)?;
        let item = string(&row["id"])?;
        let (name, data) = remote.original(root, item, 8 * 1024 * 1024).await?;
        let mut v = app_files::digest(item, &name, &data, Some(&sha));
        v["created"] = json!(true);
        v["sourceSha256"] = json!(sha);
        Ok(v)
    }
    .await;
    Ok(verify.unwrap_or_else(|_|json!({"name":filename,"created":true,"verified":false,"sourceSha256":sha,"next":"List and verify by ID. Do not create again."})))
}

pub(crate) async fn evidence(
    app: &Server,
    a: &mut Actor,
    label: Uuid,
    query: &str,
) -> Result<(Vec<Value>, bool, bool)> {
    let links = folders(a, Some(label)).await?;
    let mut limited = links.len() > 3;
    let mut hits = vec![];
    for f in links.iter().take(3) {
        let drive = records::id(&f["drive"])?;
        let root = string(&f["root"])?;
        let remote = reader(app, a, drive).await?;
        reserve(drive)?;
        let (items, cursor) = remote.search(root, query, None).await?;
        limited |= items.len() > 2 || cursor.is_string();
        for file in items.iter().take(2) {
            let name = string(&file["name"])?;
            let id = string(&file["id"])?;
            let read = f["readOriginal"] == true
                && file["size"].as_u64().is_some_and(|n| n <= 64000)
                && [".txt", ".md", ".csv"]
                    .iter()
                    .any(|ext| name.to_lowercase().ends_with(ext));
            let text = if read {
                let (fresh, raw) = remote.original(root, id, 64000).await?;
                if fresh != name {
                    return Err(stale());
                }
                String::from_utf8_lossy(&raw)
                    .chars()
                    .take(1200)
                    .collect::<String>()
            } else {
                name.to_owned()
            };
            hits.push(json!({"id":format!("{drive}/{root}/{id}"),"citation":format!("{}/{}",string(&f["name"])?,name),"text":text,"metadataOnly":!read}));
        }
    }
    if links != folders(a, Some(label)).await? {
        return Err(stale());
    }
    Ok((hits, limited, links.is_empty()))
}
