use super::*;
use axum::{body::to_bytes, http::Method};
use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
const LIMIT: usize = 8 * 1024 * 1024;
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    provider: String,
    drive: Uuid,
    root: String,
    direction: String,
    team: Uuid,
    personal: String,
    name: Option<String>,
    overwrite_token: Option<String>,
    items: Option<Vec<String>>,
}
fn size(n: usize) -> Result<()> {
    if n == 0 || n > LIMIT {
        Err(Error(Code::PAYLOAD_TOO_LARGE))
    } else {
        Ok(())
    }
}
async fn json_response(r: Response) -> Result<Value> {
    serde_json::from_slice(
        &to_bytes(r.into_body(), 4 * 1024 * 1024)
            .await
            .map_err(|_| upstream())?,
    )
    .map_err(|_| upstream())
}
async fn access(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let p = v["provider"]
        .as_str()
        .filter(|p| matches!(*p, GOOGLE | MS))
        .ok_or_else(denied)?;
    let id: Uuid = serde_json::from_value(v["drive"].clone()).map_err(|_| bad())?;
    let root = valid(v["root"].as_str().ok_or_else(bad)?, p == GOOGLE)?;
    let identity:String=sqlx::query_scalar("SELECT provider_identity_hash FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND (root_id=$4 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$4::text))) AND NOT reauth_required FOR SHARE").bind(id).bind(a.uid).bind(p).bind(root).fetch_one(&mut *a.tx).await?;
    static GRANTS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    let key = json!([a.uid, a.space, id, p, root, identity]).to_string();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| conflict())?
        .as_millis() as u64;
    let mut grants = GRANTS
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| conflict())?;
    grants.retain(|_, until| *until > now);
    if let Some(enable) = v.get("enable") {
        let until = if enable.as_bool().ok_or_else(bad)? {
            let t = now + 1800000;
            grants.insert(key, t);
            t
        } else {
            grants.remove(&key);
            0
        };
        Ok(Json(json!({"until":until})))
    } else {
        Ok(Json(json!({"active":grants.contains_key(&key)})))
    }
}
struct Context {
    app: App,
    h: HeaderMap,
    uid: Uuid,
    space: i32,
    d: Option<Drive>,
    args: Input,
}
impl Context {
    fn inward(&self) -> bool {
        self.args.direction == "to_team"
    }
    async fn check(&self) -> Result<Actor> {
        let mut a = actor(&self.app, &self.h, false).await?;
        if a.uid != self.uid || a.space != self.space {
            return Err(denied());
        }
        if let Some(d) = &self.d {
            sqlx::query("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND provider_identity_hash=$4 AND NOT reauth_required AND (root_id=$5 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$5::text))) FOR SHARE").bind(d.id).bind(a.uid).bind(&self.args.provider).bind(&d.identity).bind(&self.args.root).fetch_one(&mut *a.tx).await?;
        }
        Ok(a)
    }
    async fn box_op(&self, op: &str, params: &[(&str, &str)], data: Bytes) -> Result<Response> {
        let mut q = HashMap::from([("root".into(), self.args.root.clone())]);
        for (k, v) in params {
            q.insert(k.to_string(), v.to_string());
        }
        let mut h = self.h.clone();
        if op == "upload" {
            h.insert("content-type", "application/octet-stream".parse().unwrap());
        }
        let method = if matches!(op, "upload" | "folders") {
            Method::POST
        } else {
            Method::GET
        };
        mybox::operation(self.app.clone(), h, op, method, self.args.drive, q, data).await
    }
    async fn read(&self, item: &str) -> Result<(String, Bytes)> {
        let root = &self.args.root;
        if let Some(d) = &self.d {
            let before = d
                .chain(&self.app, root, item)
                .await?
                .pop()
                .ok_or_else(missing)?;
            let v = if d.google { "version" } else { "eTag" };
            if d.folder(&before)
                || !before[v].is_string()
                || d.google
                    && (before["capabilities"]["canDownload"] != true
                        || string(&before["mimeType"])?.starts_with("application/vnd.google-apps."))
            {
                return Err(denied());
            }
            let n = before["size"]
                .as_u64()
                .or_else(|| before["size"].as_str()?.parse().ok())
                .ok_or_else(bad)? as usize;
            size(n)?;
            let suffix = if d.google { "?alt=media" } else { "/content" };
            let mut r = self
                .app
                .http
                .get(format!("{}{suffix}", d.base(item)?))
                .bearer_auth(&d.access)
                .send()
                .await?;
            if !d.google && r.status() == Code::FOUND {
                let link = safe_link(header(r.headers(), "location").ok_or_else(upstream)?, true)?;
                r = self.app.http.get(link).send().await?;
            }
            let data = auth::bytes(r, n).await?;
            let after = d
                .chain(&self.app, root, item)
                .await?
                .pop()
                .ok_or_else(missing)?;
            if before[v] != after[v] || before["name"] != after["name"] || data.len() != n {
                return Err(conflict());
            }
            return Ok((string(&before["name"])?.into(), data.into()));
        }
        let params = [("item", item)];
        let meta = json_response(self.box_op("copy-meta", &params, Bytes::new()).await?).await?;
        size(meta["size"].as_u64().ok_or_else(bad)? as usize)?;
        let data = to_bytes(
            self.box_op("download", &params, Bytes::new())
                .await?
                .into_body(),
            LIMIT,
        )
        .await
        .map_err(|_| upstream())?;
        if meta != json_response(self.box_op("copy-meta", &params, Bytes::new()).await?).await? {
            return Err(conflict());
        }
        Ok((string(&meta["name"])?.into(), data))
    }
    async fn page(&self, folder: &str) -> Result<Vec<Value>> {
        let mut cursor = None;
        let mut rows = Vec::new();
        for _ in 0..10 {
            if let Some(d) = &self.d {
                let f = d
                    .chain(&self.app, &self.args.root, folder)
                    .await?
                    .pop()
                    .ok_or_else(missing)?;
                if !d.folder(&f) {
                    return Err(missing());
                }
                let (items, next) = d
                    .list(
                        &self.app,
                        folder,
                        &Args {
                            cursor,
                            ..Default::default()
                        },
                        false,
                        None,
                    )
                    .await?;
                rows.extend(items);
                cursor = next;
            } else {
                let mut q = vec![("folder", folder)];
                if let Some(c) = &cursor {
                    q.push(("cursor", c))
                }
                let v = json_response(self.box_op("folder", &q, Bytes::new()).await?).await?;
                rows.extend(
                    v["entries"]
                        .as_array()
                        .ok_or_else(upstream)?
                        .iter()
                        .cloned(),
                );
                cursor = v["cursor"].as_str().map(str::to_owned)
            }
            if cursor.is_none() {
                return Ok(rows);
            }
        }
        Err(Error(Code::PAYLOAD_TOO_LARGE))
    }
    async fn send(
        &self,
        parent: &str,
        filename: &str,
        data: Option<Bytes>,
    ) -> Result<Option<String>> {
        if let Some(d) = &self.d {
            let q = Args {
                root: Some(self.args.root.clone()),
                folder: Some(parent.to_owned()),
                name: Some(filename.to_owned()),
                ..Default::default()
            };
            let out = d
                .create(
                    &self.app,
                    &q,
                    &json!({"parent":parent,"name":filename}),
                    data,
                )
                .await?;
            return Ok(Some(string(&out["id"])?.into()));
        }
        if self
            .page(parent)
            .await?
            .iter()
            .any(|f| f["name"] == filename)
        {
            return Err(conflict());
        }
        if let Some(data) = data {
            self.box_op("upload", &[("folder", parent), ("name", filename)], data)
                .await?;
            return Ok(None);
        }
        let v = json!({"name":filename,"parent":parent});
        self.box_op("folders", &[], v.to_string().into()).await?;
        let rows = self.page(parent).await?;
        let mut list = rows
            .iter()
            .filter(|r| r["folder"] == true && r["name"] == filename);
        let id = string(&list.next().ok_or_else(conflict)?["id"])?;
        if list.next().is_some() {
            return Err(conflict());
        }
        Ok(Some(id.into()))
    }
    async fn single(&self, team: Uuid, personal: &str, rename: Option<&str>) -> Result<Value> {
        let mut a = self.check().await?;
        let (old, data) = if self.inward() {
            sqlx::query("SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NULL AND drive_root_allowed($3,$2,storage_id,'create')").bind(team).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
            a.tx.commit().await?;
            self.read(personal).await?
        } else {
            let (filename,n,digest):(String,i64,String)=sqlx::query_as("SELECT artcl_nm,file_sz::bigint,file_sha256 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND storage_id=1 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL AND drive_root_allowed($3,$2,storage_id,'read') FOR SHARE").bind(team).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
            size(n as usize)?;
            let res = files::download(State(self.app.clone()), self.h.clone(), Path(team)).await?;
            let data = to_bytes(res.into_body(), LIMIT)
                .await
                .map_err(|_| upstream())?;
            if format!("{:x}", Sha256::digest(&data)) != digest || data.len() != n as usize {
                return Err(conflict());
            }
            (filename, data)
        };
        size(data.len())?;
        let filename = name(rename.unwrap_or(&old))?;
        let ext = |s: &str| {
            std::path::Path::new(s)
                .extension()
                .unwrap_or_default()
                .to_ascii_lowercase()
        };
        if ext(filename) != ext(&old) {
            return Err(bad());
        }
        let mut result = json!({"copied":true,"name":filename,"size":data.len(),"sha256":format!("{:x}",Sha256::digest(&data)),"overwritten":false});
        let _current = self.check().await?;
        if self.inward() {
            let mut h = self.h.clone();
            h.insert("content-type", "application/octet-stream".parse().unwrap());
            h.remove("content-length");
            let saved = files::upload(
                State(self.app.clone()),
                h,
                Query(files::Upload {
                    parent: team,
                    name: filename.into(),
                }),
                Body::from(data),
            )
            .await?;
            result["fileId"] = json_response(saved).await?["id"].clone();
        } else if let Some(id) = self.send(personal, filename, Some(data)).await? {
            result["fileId"] = json!(id)
        }
        Ok(result)
    }
    async fn group(&self, items: &[String]) -> Result<Value> {
        let first = if self.inward() {
            self.args.personal.clone()
        } else {
            self.args.team.to_string()
        };
        let dest = if self.inward() {
            self.args.team.to_string()
        } else {
            self.args.personal.clone()
        };
        let mut targets = HashMap::from([(first.clone(), dest)]);
        let mut seen = HashSet::new();
        let mut stack = vec![(first, String::new(), 0)];
        let mut plan = Vec::new();
        while let Some((parent, prefix, depth)) = stack.pop() {
            if depth > 6 {
                return Err(Error(Code::PAYLOAD_TOO_LARGE));
            }
            self.check().await?;
            let entries = if self.inward() {
                self.page(&parent).await?
            } else {
                let id = Uuid::try_parse(&parent).map_err(|_| bad())?;
                let Json(v) = library::directory(
                    State(self.app.clone()),
                    self.h.clone(),
                    Query(library::Folder { id: Some(id) }),
                )
                .await?;
                v["entries"].as_array().ok_or_else(missing)?.clone()
            };
            for row in entries {
                let id = string(&row["id"])?.to_owned();
                if depth == 0 && !items.contains(&id) {
                    continue;
                }
                if !seen.insert(id.clone()) {
                    return Err(conflict());
                }
                if seen.len() > 20 {
                    return Err(Error(Code::PAYLOAD_TOO_LARGE));
                }
                let filename = name(string(&row["name"])?)?.to_owned();
                let path = format!("{prefix}{filename}");
                let folder = row["folder"] == true;
                if folder {
                    stack.push((id.clone(), format!("{path}/"), depth + 1))
                } else {
                    size(row["size"].as_u64().ok_or_else(bad)? as usize)?;
                }
                plan.push((id, parent.clone(), path, filename, folder));
            }
            if depth == 0 && plan.len() != items.len() {
                return Err(conflict());
            }
        }
        let mut done = Vec::new();
        for (id, parent, path, filename, folder) in plan {
            let r: Result<()> = async {
                self.check().await?;
                let to = targets.get(&parent).ok_or_else(conflict)?;
                if self.inward() {
                    let team = Uuid::try_parse(to).map_err(|_| bad())?;
                    if folder {
                        let saved = library::create(
                            State(self.app.clone()),
                            self.h.clone(),
                            Json(library::Create {
                                parent: team,
                                name: filename,
                            }),
                        )
                        .await?;
                        targets.insert(id, string(&json_response(saved).await?["id"])?.to_owned());
                    } else {
                        self.single(team, &id, Some(&filename)).await?;
                    }
                } else if folder {
                    let saved = self.send(to, &filename, None).await?.ok_or_else(conflict)?;
                    targets.insert(id, saved);
                } else {
                    self.single(
                        Uuid::try_parse(&id).map_err(|_| bad())?,
                        to,
                        Some(&filename),
                    )
                    .await?;
                }
                Ok(())
            }
            .await;
            if r.is_err() {
                return Ok(
                    json!({"copied":false,"completed":done,"failed":path,"reason":"복사 결과를 확인하세요."}),
                );
            }
            done.push(path)
        }
        Ok(json!({"copied":true,"completed":done}))
    }
}
async fn copy(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let a = actor(&app, &h, false).await?;
    let args: Input = serde_json::from_value(v).map_err(|_| bad())?;
    let group = path.as_str().ends_with("group");
    if !matches!(args.direction.as_str(), "to_team" | "to_personal")
        || group != args.items.is_some()
        || group && args.name.is_some()
        || args.items.as_ref().is_some_and(|v| {
            v.is_empty() || v.len() > 20 || v.iter().any(|s| s.is_empty() || s.len() > 512)
        })
        || args.personal.is_empty()
        || args.personal.len() > 512
    {
        return Err(bad());
    }
    if args.overwrite_token.is_some() {
        return Err(conflict());
    }
    let (uid, space) = (a.uid, a.space);
    a.tx.commit().await?;
    static SLOTS: Semaphore = Semaphore::const_new(1);
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let d = match args.provider.as_str() {
        GOOGLE | MS => {
            let mut account = management::member(&app, &h, false).await?;
            let d = Drive::load(
                &app,
                &mut account,
                args.drive,
                if args.provider == GOOGLE {
                    "/google/"
                } else {
                    "/onedrive/"
                },
            )
            .await?;
            if !d.roots.iter().any(|r| r["id"] == args.root) {
                return Err(denied());
            }
            account.tx.commit().await?;
            Some(d)
        }
        "mybox" => None,
        _ => return Err(bad()),
    };
    let ctx = Context {
        app,
        h,
        uid,
        space,
        d,
        args,
    };
    let r = if let Some(items) = &ctx.args.items {
        ctx.group(items).await?
    } else {
        ctx.single(ctx.args.team, &ctx.args.personal, ctx.args.name.as_deref())
            .await?
    };
    Ok(Json(r))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/copy-file", post(copy))
        .route("/api/copy-group", post(copy))
        .route("/api/personal-drives/copy-access", post(access))
}
