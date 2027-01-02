use crate::cloud_auth::{
    self as auth, bad, denied, endpoint, request, string, upstream, GOOGLE, MS,
};
use crate::*;
use axum::{body::Bytes, extract::MatchedPath, routing::delete};
use url::Url;

#[path = "bindings.rs"]
pub(crate) mod bindings;
#[path = "copy.rs"]
mod copy;
#[path = "personal_search.rs"]
mod personal_search;
const FOLDER: &str = "application/vnd.google-apps.folder";
const FIELDS: &str =
    "id,name,parents,mimeType,trashed,capabilities,size,version,createdTime,modifiedTime";
const MAX: usize = 16 * 1024 * 1024;
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn valid(id: &str, google: bool) -> Result<&str> {
    if id.is_empty()
        || id.len() > 256
        || id.starts_with('.')
        || !id.bytes().all(|b| {
            b.is_ascii_alphanumeric() || b"_-".contains(&b) || (!google && b"!.:=".contains(&b))
        })
    {
        return Err(bad());
    }
    Ok(id)
}
fn name(s: &str) -> Result<&str> {
    if s.is_empty()
        || s.trim() != s
        || s.ends_with('.')
        || s.chars().count() > 200
        || s.chars()
            .any(|c| c.is_control() || "/\\\"*:<>?|".contains(c))
    {
        return Err(bad());
    }
    Ok(s)
}
fn preview(s: &str) -> Option<&'static str> {
    match s {
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" => Some("image"),
        "application/pdf" => Some("pdf"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => Some("docx"),
        _ => None,
    }
}
#[derive(Default, Deserialize)]
struct Args {
    root: Option<String>,
    folder: Option<String>,
    item: Option<String>,
    select: Option<String>,
    name: Option<String>,
    size: Option<String>,
    cursor: Option<String>,
    q: Option<String>,
}
struct Drive {
    google: bool,
    id: Uuid,
    roots: Vec<Value>,
    identity: String,
    access: String,
    write: bool,
}
impl Drive {
    async fn load(app: &Server, a: &mut management::Account, id: Uuid, path: &str) -> Result<Self> {
        let google = path.contains("/google/");
        let p = if google { GOOGLE } else { MS };
        let (t, roots, identity) = auth::token(app, a, id, p).await?;
        Ok(Self {
            google,
            id,
            roots,
            identity,
            access: string(&t["access"])?.into(),
            write: auth::writable(p, &t),
        })
    }
    fn root(&self, q: &Args) -> Result<String> {
        if self.roots.is_empty() {
            return Err(conflict());
        }
        let r = self
            .roots
            .iter()
            .find(|r| q.root.as_ref().is_none_or(|s| r["id"] == s.as_str()))
            .ok_or_else(missing)?;
        Ok(valid(string(&r["id"])?, self.google)?.into())
    }
    fn base(&self, id: &str) -> Result<String> {
        valid(id, self.google)?;
        Ok(endpoint(&if self.google {
            format!("https://www.googleapis.com/drive/v3/files/{id}")
        } else if id == "root" {
            "https://graph.microsoft.com/v1.0/me/drive/root".into()
        } else {
            format!("https://graph.microsoft.com/v1.0/me/drive/items/{id}")
        }))
    }
    fn folder(&self, v: &Value) -> bool {
        if self.google {
            v["mimeType"] == FOLDER
        } else {
            v["folder"].is_object()
        }
    }
    fn parent<'a>(&self, v: &'a Value) -> Option<&'a str> {
        if self.google {
            v["parents"]
                .as_array()
                .filter(|a| a.len() == 1)?
                .first()?
                .as_str()
        } else {
            v["parentReference"]["id"].as_str()
        }
    }
    fn verify(&self, v: &Value) -> Result<()> {
        valid(string(&v["id"])?, self.google)?;
        string(&v["name"])?;
        if self.google {
            if v["trashed"] != false
                || v["mimeType"] == "application/vnd.google-apps.shortcut"
                || self.folder(v) && v["capabilities"]["canListChildren"] != true
            {
                return Err(missing());
            }
        } else {
            if !v["remoteItem"].is_null()
                || !v["deleted"].is_null()
                || (!self.folder(v) && !v["file"].is_object())
            {
                return Err(missing());
            }
            if let Some(d) = v["parentReference"]["driveId"].as_str() {
                if hash(d) != self.identity {
                    return Err(missing());
                }
            } else if !v["root"].is_object() {
                return Err(missing());
            }
        }
        Ok(())
    }
    async fn item(&self, app: &Server, id: &str) -> Result<Value> {
        let mut b = app.http.get(self.base(id)?).bearer_auth(&self.access);
        if self.google {
            b = b.query(&[("fields", FIELDS)])
        }
        let v = request(b).await?;
        self.verify(&v)?;
        if id != "root" && v["id"] != id {
            return Err(missing());
        }
        Ok(v)
    }
    async fn chain(&self, app: &Server, root: &str, id: &str) -> Result<Vec<Value>> {
        let mut target = id.to_owned();
        let mut chain = Vec::new();
        for _ in 0..64 {
            let v = self.item(app, &target).await?;
            if !chain.is_empty() && !self.folder(&v) {
                return Err(missing());
            }
            let done = v["id"] == root;
            if !done {
                target = self.parent(&v).ok_or_else(missing)?.into()
            }
            chain.push(v);
            if done {
                chain.reverse();
                return Ok(chain);
            }
        }
        Err(missing())
    }
    fn public(&self, v: &Value) -> Value {
        let folder = self.folder(v);
        if self.google {
            let cap = &v["capabilities"];
            json!({"id":v["id"],"name":v["name"],"folder":folder,"mimeType":v["mimeType"],
 "size":v["size"].as_str().and_then(|s|s.parse::<u64>().ok()),"createdAt":v["createdTime"],"modifiedAt":v["modifiedTime"],
 "preview":null,"available":true,"downloadable":cap["canDownload"]==true,
 "trashVersion":v["version"].as_str().filter(|_|!folder).map(|s|format!("\"{s}\"")),
 "canRename":self.write&&cap["canRename"]==true,"canTrash":self.write&&cap["canTrash"]==true,"editableAtSource":cap["canEdit"]==true})
        } else {
            let mime = &v["file"]["mimeType"];
            json!({"id":v["id"],"name":v["name"],"folder":folder,"mimeType":mime,"size":v["size"],"createdAt":v["createdDateTime"],"modifiedAt":v["lastModifiedDateTime"],
 "preview":mime.as_str().filter(|_|v["size"].as_u64().is_some_and(|n|n<=MAX as u64)).and_then(preview)})
        }
    }
    async fn list(
        &self,
        app: &Server,
        parent: &str,
        q: &Args,
        select: bool,
        exact: Option<&str>,
    ) -> Result<(Vec<Value>, Option<String>)> {
        valid(parent, self.google)?;
        let mut url = Url::parse(&if self.google {
            endpoint("https://www.googleapis.com/drive/v3/files")
        } else {
            format!("{}/children", self.base(parent)?)
        })
        .map_err(|_| bad())?;
        if self.google {
            let mut filter = format!("'{parent}' in parents and trashed = false");
            if select {
                filter += &format!(" and mimeType = '{FOLDER}'")
            }
            if let Some(s) = exact.or(q.q.as_deref()) {
                if s.len() > 800 {
                    return Err(bad());
                }
                filter += &format!(
                    " and name {} '{}'",
                    if exact.is_some() { "=" } else { "contains" },
                    s.replace('\\', "\\\\").replace('\'', "\\'")
                );
            }
            url.query_pairs_mut()
                .append_pair("q", &filter)
                .append_pair(
                    "fields",
                    &format!("nextPageToken,incompleteSearch,files({FIELDS})"),
                )
                .append_pair("pageSize", "100");
        }
        if let Some(s) = &q.cursor {
            if s.len() > 4096 {
                return Err(bad());
            }
            url.query_pairs_mut().append_pair(
                if self.google {
                    "pageToken"
                } else {
                    "$skiptoken"
                },
                s,
            );
        }
        let data = request(app.http.get(url).bearer_auth(&self.access)).await?;
        if data["incompleteSearch"] == true {
            return Err(upstream());
        }
        let raw = data[if self.google { "files" } else { "value" }]
            .as_array()
            .ok_or_else(upstream)?;
        if exact.is_some() && !raw.is_empty() {
            return Err(conflict());
        }
        let items = raw
            .iter()
            .filter(|v| {
                self.verify(v).is_ok()
                    && self.parent(v) == Some(parent)
                    && (!select || self.folder(v))
            })
            .map(|v| {
                let mut x = self.public(v);
                if !self.google {
                    x["trashVersion"] = if select {
                        Value::Null
                    } else if self.folder(v) {
                        if !self.write {
                            Value::Null
                        } else if v["cTag"].is_string() {
                            v["cTag"].clone()
                        } else if v["folder"]["childCount"] == 0 {
                            v["eTag"].clone()
                        } else {
                            Value::Null
                        }
                    } else {
                        v["eTag"].clone()
                    };
                }
                x
            })
            .collect();
        let next = if self.google {
            data["nextPageToken"].as_str().map(str::to_owned)
        } else {
            data["@odata.nextLink"]
                .as_str()
                .and_then(|s| Url::parse(s).ok())
                .filter(|u| u.origin().ascii_serialization() == "https://graph.microsoft.com")
                .and_then(|u| {
                    u.query_pairs()
                        .find(|(k, _)| k.eq_ignore_ascii_case("$skiptoken"))
                        .map(|(_, v)| v.into_owned())
                })
        };
        if exact.is_some() && next.is_some() {
            return Err(conflict());
        }
        Ok((items, next))
    }
    async fn browse(&self, app: &Server, q: &Args, picker: bool) -> Result<Value> {
        let selecting = picker
            || if self.google {
                self.roots.is_empty() && q.root.is_none()
            } else {
                q.select.as_deref() == Some("1")
            };
        let root = if selecting {
            string(&self.item(app, "root").await?["id"])?.to_owned()
        } else {
            self.root(q)?
        };
        let folder = q.folder.as_deref().unwrap_or(&root);
        let chain = self.chain(app, &root, folder).await?;
        let current = chain.last().ok_or_else(missing)?;
        if !self.folder(current) {
            return Err(missing());
        }
        let (entries, cursor) = self.list(app, folder, q, selecting, None).await?;
        self.chain(app, &root, folder).await?;
        let trail: Vec<_> = chain
            .iter()
            .map(|v| json!({"id":v["id"],"name":v["name"]}))
            .collect();
        let parent = chain.iter().rev().nth(1).map(|v| &v["id"]);
        let mut view = json!({"current":self.public(current),"parentId":parent,"entries":entries,"cursor":cursor});
        if self.google {
            view.as_object_mut().unwrap().extend(json!({"trail":trail,"selecting":selecting,"canAddChildren":self.write&&current["capabilities"]["canAddChildren"]==true,"svn":null,"svnBlocked":true,"appFileEdit":false,"syncWritable":false}).as_object().unwrap().clone())
        }
        Ok(view)
    }
    async fn change_root(
        &mut self,
        app: &Server,
        a: &mut management::Account,
        q: &Args,
        input: Option<Value>,
    ) -> Result<Value> {
        let (prior, next) = if let Some(b) = input {
            let f = b["folder"].as_str().ok_or_else(bad)?;
            let root = self.item(app, "root").await?;
            let root_id = string(&root["id"])?;
            if self.google && root_id == f {
                return Err(denied());
            }
            let v = self
                .chain(app, root_id, f)
                .await?
                .pop()
                .ok_or_else(missing)?;
            if !self.folder(&v) {
                return Err(bad());
            }
            let prior = b["replace"].as_str().map(str::to_owned);
            if self.google && prior.is_none() && !self.roots.is_empty() && b["add"] != true {
                return Err(conflict());
            }
            if self.roots.iter().any(|r| r["id"] == f) {
                return Err(conflict());
            }
            (prior, Some(json!({"id":f,"name":v["name"]})))
        } else {
            (Some(q.root.clone().ok_or_else(bad)?), None)
        };
        if let Some(old) = prior {
            let n = self
                .roots
                .iter()
                .position(|r| r["id"] == old)
                .ok_or_else(missing)?;
            if self.google&&sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2)").bind(self.id).bind(&old).fetch_one(&mut *a.tx).await?{return Err(conflict())}
            self.roots.remove(n);
            if let Some(v) = next {
                self.roots.insert(n, v)
            }
        } else if let Some(v) = next {
            self.roots.push(v)
        }
        if self.roots.len() > 8 {
            return Err(conflict());
        }
        let first = self.roots.first();
        sqlx::query("UPDATE personal_drive_connection SET root_id=$2,root_name=$3,additional_roots=$4 WHERE id=$1 AND account_id=$5").bind(self.id).bind(first.and_then(|v|v["id"].as_str())).bind(first.and_then(|v|v["name"].as_str())).bind(json!(self.roots.iter().skip(1).collect::<Vec<_>>())).bind(a.uid).execute(&mut *a.tx).await?;
        sqlx::query_scalar::<_, Value>(include_str!("../../platform/sql/connections.sql"))
            .bind(a.uid)
            .fetch_all(&mut *a.tx)
            .await?
            .into_iter()
            .find(|v| v["id"] == self.id.to_string())
            .ok_or_else(missing)
    }
    async fn create(
        &self,
        app: &Server,
        q: &Args,
        body: &Value,
        upload: Option<Bytes>,
    ) -> Result<Value> {
        if !self.write {
            return Err(denied());
        }
        let root = self.root(q)?;
        let parent = if upload.is_some() {
            q.folder.as_deref().unwrap_or(&root)
        } else {
            body["parent"].as_str().ok_or_else(bad)?
        };
        let filename = name(
            if upload.is_some() {
                q.name.as_deref()
            } else {
                body["name"].as_str()
            }
            .ok_or_else(bad)?,
        )?;
        let folder = self
            .chain(app, &root, parent)
            .await?
            .pop()
            .ok_or_else(missing)?;
        if !self.folder(&folder) {
            return Err(missing());
        }
        let b = if self.google {
            if folder["capabilities"]["canAddChildren"] != true {
                return Err(denied());
            }
            self.list(app, parent, &Args::default(), false, Some(filename))
                .await?;
            self.chain(app, &root, parent).await?;
            let mut meta = json!({"name":filename,"parents":[parent]});
            if let Some(data) = upload {
                let boundary = Uuid::new_v4().simple().to_string();
                let mut payload=format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
                payload.extend_from_slice(&data);
                payload.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
                app.http.post(endpoint("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name")).header("content-type",format!("multipart/related; boundary={boundary}")).body(payload)
            } else {
                meta["mimeType"] = json!(FOLDER);
                app.http
                    .post(endpoint(
                        "https://www.googleapis.com/drive/v3/files?fields=id,name",
                    ))
                    .json(&meta)
            }
        } else if let Some(data) = upload {
            let encoded: String = filename.bytes().map(|b| format!("%{b:02X}")).collect();
            app.http
                .put(format!(
                    "{}:/{encoded}:/content?@microsoft.graph.conflictBehavior=fail",
                    self.base(parent)?
                ))
                .header("content-type", "application/octet-stream")
                .body(data)
        } else {
            app.http.post(format!("{}/children",self.base(parent)?)).json(&json!({"name":filename,"folder":{},"@microsoft.graph.conflictBehavior":"fail"}))
        };
        let saved = request(b.bearer_auth(&self.access)).await?;
        if saved["name"] != filename || !saved["id"].is_string() {
            return Err(upstream());
        }
        if self.google {
            return Ok(json!({"name":filename,"id":saved["id"]}));
        }
        let mut v = self.public(&saved);
        if !self.folder(&saved) {
            v["immediatelySearchable"] = json!(false)
        }
        Ok(v)
    }
}
fn safe_link(s: &str, media: bool) -> Result<Url> {
    let url = Url::parse(s).map_err(|_| upstream())?;
    let host = url.host_str().ok_or_else(upstream)?;
    let ok = if media {
        host == "my.microsoftpersonalcontent.com"
            || host.ends_with(".files.1drv.com")
            || host.ends_with(".storage.live.com")
            || host.strip_suffix("-mediap.svc.ms").is_some_and(|s| {
                !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
    } else {
        matches!(host, "onedrive.live.com" | "1drv.ms")
    };
    if !ok
        || url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(upstream());
    }
    Ok(url)
}
impl Drive {
    async fn protect_folders(
        &self,
        app: &Server,
        a: &mut management::Account,
        root: &str,
    ) -> Result<std::collections::HashSet<String>> {
        let mut protected = std::collections::HashSet::from([root.to_owned()]);
        let ids:Vec<String>=sqlx::query_scalar("SELECT x->>'id' FROM personal_drive_connection d CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(jsonb_build_object('id',d.root_id))||d.additional_roots) AS x WHERE d.account_id=$1 AND d.provider='onedrive' AND d.provider_identity_hash=$2 AND x->>'id' IS NOT NULL").bind(a.uid).bind(&self.identity).fetch_all(&mut *a.tx).await?;
        for mut id in ids {
            let mut seen = std::collections::HashSet::new();
            while !protected.contains(&id) {
                if !seen.insert(id.clone()) || seen.len() > 64 {
                    return Err(conflict());
                }
                let f = self.item(app, &id).await?;
                if !self.folder(&f) {
                    return Err(conflict());
                }
                let Some(parent) = self.parent(&f) else { break };
                id = parent.into()
            }
            protected.extend(seen);
        }
        Ok(protected)
    }
    async fn file(
        &self,
        app: &Server,
        a: &mut management::Account,
        q: &Args,
        op: &str,
        h: &HeaderMap,
        input: &Value,
    ) -> Result<Response> {
        let root = self.root(q)?;
        let id = q.item.as_deref().ok_or_else(bad)?;
        let item = self
            .chain(app, &root, id)
            .await?
            .pop()
            .ok_or_else(missing)?;
        let directory = op == "trash-folder";
        if self.folder(&item) != directory || directory && self.google {
            return Err(missing());
        }
        if op == "open" {
            let link = if self.google {
                format!("https://drive.google.com/open?id={id}")
            } else {
                safe_link(string(&item["webUrl"])?, false)?.to_string()
            };
            return Ok((
                Code::SEE_OTHER,
                [
                    ("location", link),
                    ("referrer-policy", "no-referrer".into()),
                ],
            )
                .into_response());
        }
        if matches!(op, "file" | "file-change" | "trash-folder") {
            if !self.write {
                return Err(denied());
            }
            let trash = op == "file" || directory;
            let version = if self.google {
                if item["capabilities"][if trash { "canTrash" } else { "canRename" }] != true {
                    return Err(denied());
                }
                format!("\"{}\"", string(&item["version"])?)
            } else if directory {
                if self.protect_folders(app, a, &root).await?.contains(id) {
                    return Err(conflict());
                }
                if item["parentReference"]["driveId"]
                    .as_str()
                    .is_none_or(|s| hash(s) != self.identity)
                {
                    return Err(denied());
                }
                if let Some(tag) = item["cTag"].as_str() {
                    tag.to_owned()
                } else {
                    if item["folder"]["childCount"] != 0 {
                        return Err(denied());
                    }
                    let children = request(
                        app.http
                            .get(format!("{}/children", self.base(id)?))
                            .bearer_auth(&self.access),
                    )
                    .await?;
                    if children["value"].as_array().is_none_or(|v| !v.is_empty())
                        || !children["@odata.nextLink"].is_null()
                    {
                        return Err(conflict());
                    }
                    string(&item["eTag"])?.to_owned()
                }
            } else {
                string(&item["eTag"])?.to_owned()
            };
            if !self.google {
                let tag = version.strip_prefix("W/").unwrap_or(&version);
                if tag.len() < 3
                    || !tag.starts_with('"')
                    || !tag.ends_with('"')
                    || !tag[1..tag.len() - 1]
                        .bytes()
                        .all(|b| b.is_ascii_graphic() && b != b'"')
                {
                    return Err(denied());
                }
            }
            if header(h, "if-match") != Some(version.as_str()) {
                return Err(conflict());
            }
            let mut b = if !self.google && trash {
                app.http.delete(self.base(id)?)
            } else {
                let patch = if trash {
                    json!({"trashed":true})
                } else if input.as_object().is_none_or(|v| v.len() != 1) {
                    return Err(bad());
                } else if let Some(n) = input["name"].as_str() {
                    let n = name(n)?;
                    if self.google && item["name"] != n {
                        self.list(
                            app,
                            self.parent(&item).ok_or_else(missing)?,
                            &Args::default(),
                            false,
                            Some(n),
                        )
                        .await?;
                    }
                    json!({"name":n})
                } else if !self.google {
                    let parent = input["parent"].as_str().ok_or_else(bad)?;
                    let target = self
                        .chain(app, &root, parent)
                        .await?
                        .pop()
                        .ok_or_else(missing)?;
                    if !self.folder(&target) {
                        return Err(denied());
                    }
                    json!({"parentReference":{"id":parent}})
                } else {
                    return Err(bad());
                };
                app.http.patch(self.base(id)?).json(&patch)
            };
            if self.google {
                let check = self
                    .chain(app, &root, id)
                    .await?
                    .pop()
                    .ok_or_else(missing)?;
                if check["version"] != item["version"] || check["parents"] != item["parents"] {
                    return Err(conflict());
                }
            } else {
                b = b.header("if-match", version)
            }
            if trash && !self.google {
                let result = sqlx::query(include_str!("sql/remember-trash.sql"))
                    .bind(self.id)
                    .bind(id)
                    .bind(&root)
                    .bind(string(&item["name"])?)
                    .bind(directory)
                    .bind(a.uid)
                    .execute(&mut *a.tx)
                    .await?;
                if result.rows_affected() != 1 {
                    return Err(missing());
                }
            }
            let response = b.bearer_auth(&self.access).send().await?;
            if trash
                && !self.google
                && response.status().is_success()
                && response.status() != Code::NO_CONTENT
            {
                return Err(upstream());
            }
            auth::bytes(response, 1024 * 1024).await?;
            return Ok(if self.google {
                Json(json!({"id":id})).into_response()
            } else {
                Code::NO_CONTENT.into_response()
            });
        }
        let mime = item["file"]["mimeType"].as_str().unwrap_or("");
        if op == "preview"
            && (preview(mime).is_none() || item["size"].as_u64().is_none_or(|s| s > MAX as u64))
        {
            return Err(Error(Code::UNSUPPORTED_MEDIA_TYPE));
        }
        let suffix = match op {
            "thumbnail" if q.size.as_deref() == Some("medium") => "thumbnails/0/medium/content",
            "thumbnail" => "thumbnails/0/small/content",
            "download" | "preview" => "content",
            _ => return Err(missing()),
        };
        let mut r = app
            .http
            .get(format!("{}/{suffix}", self.base(id)?))
            .bearer_auth(&self.access)
            .send()
            .await?;
        if r.status() == Code::FOUND {
            let url = safe_link(header(r.headers(), "location").ok_or_else(upstream)?, true)?;
            r = app.http.get(url).send().await?;
        }
        if r.status() != Code::OK {
            return Err(upstream());
        }
        let mut out = Response::builder()
            .header("x-content-type-options", "nosniff")
            .header("content-security-policy", "sandbox; frame-ancestors 'self'");
        if op == "download" {
            let encoded: String = string(&item["name"])?
                .bytes()
                .map(|b| format!("%{b:02X}"))
                .collect();
            out = out
                .header("content-type", "application/octet-stream")
                .header(
                    "content-disposition",
                    format!("attachment; filename*=UTF-8''{encoded}"),
                );
            return out
                .body(Body::from_stream(r.bytes_stream()))
                .map_err(|_| upstream());
        }
        let actual = header(r.headers(), "content-type")
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("");
        let ty = if op == "thumbnail" && preview(actual) == Some("image") {
            actual
        } else if op == "preview" && (actual == mime || actual == "application/octet-stream") {
            mime
        } else {
            return Err(upstream());
        };
        out = out
            .header("content-type", ty)
            .header("content-disposition", "inline");
        out.body(Body::from(
            auth::bytes(r, if op == "thumbnail" { 1024 * 1024 } else { MAX }).await?,
        ))
        .map_err(|_| upstream())
    }
}
async fn handle(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    method: axum::http::Method,
    Path(id): Path<Uuid>,
    Query(q): Query<Args>,
    data: Bytes,
) -> Result<Response> {
    let path = route.as_str();
    let op = path.rsplit('/').next().ok_or_else(bad)?;
    let body: Value = if op == "upload" {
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
        if data.len() > 32768
            || !header(&h, "content-type")
                .is_some_and(|s| s.split(';').next() == Some("application/json"))
        {
            return Err(bad());
        }
        serde_json::from_slice(&data).map_err(|_| bad())?
    };
    let mut a = management::member(&app, &h, false).await?;
    let mut d = Drive::load(&app, &mut a, id, path).await?;
    // Persist a rotated refresh token even if the subsequent file operation fails.
    a.tx.commit().await?;
    let mut a = management::member(&app, &h, false).await?;
    if op == "root" || op == "folder" && method == axum::http::Method::DELETE {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,857129))")
            .bind(a.uid.to_string())
            .execute(&mut *a.tx)
            .await?;
    }
    let current = Drive::load(&app, &mut a, id, path).await?;
    if current.roots != d.roots || current.identity != d.identity {
        return Err(conflict());
    }
    d = current;
    let response = match op {
        "folder" if method == axum::http::Method::DELETE => {
            d.file(&app, &mut a, &q, "trash-folder", &h, &body).await?
        }
        "folder" | "picker" => Json(d.browse(&app, &q, op == "picker").await?).into_response(),
        "root" => Json(
            d.change_root(
                &app,
                &mut a,
                &q,
                (method == axum::http::Method::POST).then_some(body),
            )
            .await?,
        )
        .into_response(),
        "folders" | "upload" => {
            let mut saved = d
                .create(&app, &q, &body, (op == "upload").then_some(data))
                .await?;
            if op == "upload" && !d.google {
                let root = d.root(&q)?;
                let parent = q.folder.as_deref().unwrap_or(&root);
                personal_search::remember(&mut a, id, &root, parent, &saved).await?;
                saved["immediatelySearchable"] = json!(true);
            }
            (Code::CREATED, Json(saved)).into_response()
        }
        "permissions" => {
            let root = d.root(&q)?;
            d.chain(&app, &root, &root).await?;
            Json(json!({"canRead":true,"canCreateFiles":d.write,"canCreateFolders":d.write,"canTrashFiles":d.write,"canEditFiles":d.write})).into_response()
        }
        _ => d.file(&app, &mut a, &q, op, &h, &body).await?,
    };
    a.tx.commit().await?;
    Ok(response)
}
pub fn routes() -> Router<App> {
    Router::new()
        .merge(bindings::routes())
        .merge(copy::routes())
        .route("/api/personal-drives/search", get(personal_search::search))
        .route("/api/personal-drives/trash", get(trash))
        .route("/api/personal-drives/google/{id}/folder", get(handle))
        .route("/api/personal-drives/google/{id}/picker", get(handle))
        .route(
            "/api/personal-drives/google/{id}/root",
            post(handle).delete(handle),
        )
        .route("/api/personal-drives/google/{id}/folders", post(handle))
        .route(
            "/api/personal-drives/google/{id}/upload",
            post(handle).layer(DefaultBodyLimit::max(MAX)),
        )
        .route("/api/personal-drives/google/{id}/file-change", post(handle))
        .route("/api/personal-drives/google/{id}/file", delete(handle))
        .route("/api/personal-drives/google/{id}/open", get(handle))
        .route(
            "/api/personal-drives/{id}/folder",
            get(handle).delete(handle),
        )
        .route(
            "/api/personal-drives/{id}/root",
            post(handle).delete(handle),
        )
        .route("/api/personal-drives/{id}/folders", post(handle))
        .route(
            "/api/personal-drives/{id}/upload",
            post(handle).layer(DefaultBodyLimit::max(MAX)),
        )
        .route("/api/personal-drives/{id}/file-change", post(handle))
        .route("/api/personal-drives/{id}/file", delete(handle))
        .route("/api/personal-drives/{id}/permissions", get(handle))
        .route("/api/personal-drives/{id}/open", get(handle))
        .route("/api/personal-drives/{id}/download", get(handle))
        .route("/api/personal-drives/{id}/thumbnail", get(handle))
        .route("/api/personal-drives/{id}/preview", get(handle))
}

#[derive(Deserialize)]
struct TrashPage {
    #[serde(default)]
    offset: i64,
}
async fn trash(
    State(app): State<App>,
    h: HeaderMap,
    Query(page): Query<TrashPage>,
) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    if !auth::enabled(MS) {
        return Ok(Json(json!({"items":[],"nextOffset":null,"partial":false})));
    }
    if !(0..=100000).contains(&page.offset) {
        return Err(bad());
    }
    type Record = (Uuid, String, String, String, bool, String);
    let rows: Vec<Record> = sqlx::query_as(include_str!("sql/recent-trash.sql"))
        .bind(a.uid)
        .bind(21_i64)
        .bind(page.offset)
        .fetch_all(&mut *a.tx)
        .await?;
    let next = (rows.len() > 20).then_some(page.offset + 20);
    a.tx.commit().await?;
    let mut partial = false;
    let mut items = vec![];
    let end = tokio::time::Instant::now() + Duration::from_secs(12);
    for (id, item, root, name, folder, at) in rows.into_iter().take(20) {
        let check = async {
            let mut member = management::member(&app, &h, false).await?;
            if member.uid != a.uid {
                return Err(denied());
            }
            let d = Drive::load(&app, &mut member, id, "/trash").await?;
            let link = d
                .roots
                .iter()
                .find(|r| r["id"] == root)
                .ok_or_else(missing)?;
            let url = format!(
                "{}?includeDeletedItems=true&$select=id,deleted",
                d.base(&item)?
            );
            let result = request(app.http.get(url).bearer_auth(&d.access)).await?;
            if result["id"] != item
                || !(result["deleted"].is_null() || result["deleted"].is_object())
            {
                return Err(upstream());
            }
            member.tx.commit().await?;
            Ok(result["deleted"].is_object().then(|| {
                json!({
                    "id":format!("{id}:{item}"),"name":name,"folder":folder,
                    "rootName":link["name"],"trashedAt":at
                })
            }))
        };
        match tokio::time::timeout_at(end, check).await {
            Ok(Ok(Some(entry))) => items.push(entry),
            Ok(Ok(None)) | Ok(Err(Error(Code::NOT_FOUND))) => (),
            Ok(Err(_)) => partial = true,
            Err(_) => {
                partial = true;
                break;
            }
        }
    }
    Ok(Json(
        json!({"items":items,"nextOffset":next,"partial":partial}),
    ))
}
