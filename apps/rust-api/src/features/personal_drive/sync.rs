// Google / SVN comparisons never infer a deletion from an absent remote entry.
use super::*;
use dav::pull::Remote;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

#[derive(Serialize, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
struct File {
    id: String,
    path: String,
    folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    mime_type: String,
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}
fn norm(s: &str) -> String {
    s.nfc().collect()
}
fn clock() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
async fn inventory(
    app: &Server,
    d: &Drive,
    root: &str,
    folder: &str,
    rules: &[String],
) -> Result<Vec<File>> {
    if !d
        .chain(app, root, folder)
        .await?
        .last()
        .is_some_and(|v| d.folder(v))
    {
        return Err(missing());
    }
    let mut queue = vec![(folder.to_owned(), String::new())];
    let mut seen = HashSet::from([folder.to_owned()]);
    let mut out = Vec::new();
    let mut pages = 0;
    while let Some((parent, prefix)) = queue.pop() {
        let mut cursor = String::new();
        let mut cursors = HashSet::new();
        loop {
            pages += 1;
            if pages > 2000 {
                return Err(Error(Code::PAYLOAD_TOO_LARGE));
            }
            let mut url = Url::parse(&endpoint("https://www.googleapis.com/drive/v3/files"))
                .map_err(|_| bad())?;
            url.query_pairs_mut()
                .append_pair(
                    "q",
                    &format!("'{}' in parents and trashed = false", valid(&parent, true)?),
                )
                .append_pair(
                    "fields",
                    &format!("nextPageToken,incompleteSearch,files({FIELDS},sha256Checksum)"),
                )
                .append_pair("pageSize", "100");
            if !cursor.is_empty() {
                url.query_pairs_mut().append_pair("pageToken", &cursor);
            }
            let page = request(app.http.get(url).bearer_auth(&d.access)).await?;
            if page["incompleteSearch"] == true {
                return Err(upstream());
            }
            for v in page["files"].as_array().ok_or_else(upstream)? {
                let id = valid(string(&v["id"])?, true)?;
                if v["trashed"] != false
                    || d.parent(v) != Some(&parent)
                    || !seen.insert(id.to_owned())
                {
                    return Err(conflict());
                }
                let title = string(&v["name"])?;
                let path = format!("{prefix}{}", title.replace('/', "／"));
                let folder = d.folder(v);
                if ignored(rules, &path, folder) {
                    continue;
                }
                if out.len() >= 1000
                    || path.split('/').count() > 24
                    || path.encode_utf16().count() > 2048
                {
                    return Err(Error(Code::PAYLOAD_TOO_LARGE));
                }
                let mime = string(&v["mimeType"])?;
                let reason = if name(title).is_err() || title.contains('%') {
                    Some("SVN 경로로 사용할 수 없는 이름")
                } else if mime == "application/vnd.google-apps.shortcut" {
                    Some("바로가기 제외")
                } else if folder {
                    (v["capabilities"]["canListChildren"] != true).then_some("폴더 접근 제한")
                } else if mime.starts_with("application/vnd.google-apps.") {
                    Some("Google 문서 변환 미지원")
                } else {
                    (v["capabilities"]["canDownload"] != true).then_some("다운로드 권한 확인 필요")
                };
                if folder && reason.is_none() {
                    queue.push((id.to_owned(), format!("{path}/")))
                }
                out.push(File {
                    id: id.into(),
                    path,
                    folder,
                    reason,
                    mime_type: mime.into(),
                    hash: v["sha256Checksum"]
                        .as_str()
                        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                        .map(str::to_ascii_lowercase),
                    size: v["size"]
                        .as_u64()
                        .or_else(|| v["size"].as_str().and_then(|s| s.parse().ok())),
                    version: v["version"].as_str().map(str::to_owned),
                });
            }
            let Some(next) = page["nextPageToken"].as_str() else {
                break;
            };
            if next.is_empty() || next.len() > 4096 || !cursors.insert(next.to_owned()) {
                return Err(upstream());
            }
            cursor = next.into();
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}
struct Link {
    drive: Drive,
    root: String,
    folder: String,
    svn: Uuid,
    dir: String,
    login: dav::Login,
    state: Value,
    base: Value,
    exclude: Vec<String>,
    binding: Uuid,
}
struct Comparison {
    files: Vec<File>,
    remote: Vec<Remote>,
    baseline: Vec<Value>,
    output: Value,
}
impl Link {
    async fn load(
        app: &Server,
        a: &mut management::Account,
        id: Uuid,
        q: &Args,
        binding: Uuid,
        writing: bool,
    ) -> Result<Self> {
        if writing
            && !sqlx::query_scalar::<_, bool>(
                "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
            )
            .bind(binding.to_string())
            .fetch_one(&mut *a.tx)
            .await?
        {
            return Err(conflict());
        }
        let drive = Drive::load(app, a, id, "/google/").await?;
        let root = drive.root(q)?;
        let (folder,svn,dir,state,base,pending):(String,Uuid,String,Value,Value,bool)=sqlx::query_as("SELECT folder_id,svn_id,directory,sync_state,baseline,commit_log->0 IS NOT NULL AND commit_log->0->>'revision' IS NULL FROM google_svn_binding WHERE id=$1 AND drive_id=$2 AND root_id=$3 FOR UPDATE").bind(binding).bind(id).bind(&root).fetch_one(&mut *a.tx).await?;
        if writing && pending {
            return Err(conflict());
        }
        let login = dav::credentials(a, svn).await?;
        let exclude = state
            .get("ignore")
            .map(rules)
            .transpose()?
            .unwrap_or_default();
        if ["aliases", "exports"]
            .iter()
            .any(|k| state[*k].as_array().is_some_and(|v| !v.is_empty()))
        {
            return Err(conflict());
        }
        Ok(Self {
            drive,
            root,
            folder,
            svn,
            dir,
            state,
            base,
            exclude,
            login,
            binding,
        })
    }
    async fn scan(&self, app: &Server) -> Result<(Vec<File>, Vec<Remote>)> {
        tokio::try_join!(
            inventory(app, &self.drive, &self.root, &self.folder, &self.exclude),
            dav::pull::inventory(app, &self.login, &self.dir, false, true, |path, folder| {
                ignored(&self.exclude, path, folder)
            })
        )
    }
    async fn read(&self, app: &Server, r: &Remote) -> Result<Vec<u8>> {
        if r.size > MAX as u64 {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        let path = if self.dir.is_empty() {
            r.path.clone()
        } else {
            format!("{}/{}", self.dir, r.path)
        };
        let data = auth::bytes(
            dav::fetch_original(app, &self.login, &path, &r.etag).await?,
            r.size as usize,
        )
        .await?;
        if data.len() as u64 != r.size {
            return Err(conflict());
        }
        Ok(data)
    }
    async fn compare(&self, app: &Server) -> Result<Comparison> {
        let (files, remote) = self.scan(app).await?;
        let mut baseline = self.base.as_array().ok_or_else(conflict)?.clone();
        let paths: BTreeSet<_> = files
            .iter()
            .map(|f| norm(&f.path))
            .chain(remote.iter().map(|r| norm(&r.path)))
            .collect();
        let mut blocked = HashSet::new();
        let mut rows = Vec::new();
        let mut budget = 3 * MAX as u64;
        for path in paths {
            let mut left = files.iter().filter(|f| norm(&f.path) == path);
            let mut right = remote.iter().filter(|r| norm(&r.path) == path);
            let (g, r) = (left.next(), right.next());
            let duplicate = left.next().is_some() || right.next().is_some();
            let folder = g.map(|f| f.folder).or(r.map(|r| r.folder)).unwrap();
            let old = baseline.iter().find(|b| b["path"] == path);
            let (status, why) = if path
                .match_indices('/')
                .any(|(i, _)| blocked.contains(&path[..i]))
            {
                ("check", "상위 폴더 확인 필요")
            } else if duplicate {
                ("check", "동일 경로 중복")
            } else if let Some(reason) = g.and_then(|f| f.reason) {
                ("check", reason)
            } else if g.is_some_and(|f| {
                baseline
                    .iter()
                    .any(|b| b["id"] == f.id && b["path"] != path)
            }) {
                ("check", "Google Drive 경로 변경 확인 필요")
            } else if old.is_some_and(|b| {
                r.is_none() || g.is_none_or(|f| b["id"] != f.id || b["folder"] != f.folder)
            }) {
                ("check", "이동·삭제 또는 접근 권한 확인 필요")
            } else {
                match (g, r) {
                    (None, Some(_)) => ("receive", "SVN에만 있음"),
                    (Some(_), None) => ("send", "Google Drive에만 있음"),
                    (Some(f), Some(r)) if f.folder != r.folder => ("check", "파일과 폴더가 겹침"),
                    (Some(_), Some(_)) if folder => ("same", "동일"),
                    (Some(f), Some(_)) if f.hash.is_none() || f.size.is_none() => {
                        ("check", "내용 확인 불가")
                    }
                    (Some(f), Some(r)) if old.is_none() && f.size != Some(r.size) => {
                        ("check", "내용 다름")
                    }
                    (Some(_), Some(r)) if r.size > MAX as u64 || r.size > budget => {
                        ("check", "비교 용량 한도 초과")
                    }
                    (Some(f), Some(r)) => {
                        budget -= r.size;
                        let digest = format!("{:x}", Sha256::digest(self.read(app, r).await?));
                        if f.hash.as_ref() == Some(&digest) {
                            if f.size != Some(r.size) {
                                return Err(conflict());
                            }
                            ("same", "동일")
                        } else if let Some(b) = old {
                            if b["hash"] == json!(f.hash) {
                                ("receive", "SVN 수정")
                            } else if b["hash"] == digest {
                                ("send", "Google Drive 수정")
                            } else {
                                ("check", "양쪽 수정")
                            }
                        } else {
                            ("check", "내용 다름")
                        }
                    }
                    _ => return Err(conflict()),
                }
            };
            if status == "check" && (folder || r.is_some_and(|r| r.folder)) {
                blocked.insert(path.clone());
            }
            if status == "same" {
                let f = g.unwrap();
                baseline.retain(|v| v["path"] != path);
                baseline.push(json!({"path":path,"id":f.id,"folder":folder,"hash":f.hash,"etag":r.unwrap().etag}));
            }
            let mut actions = Vec::new();
            if status == "receive" && g.is_none() && r.is_some_and(|r| r.size <= MAX as u64) {
                actions.push("receive")
            }
            if status == "send"
                && g.is_some_and(|f| f.version.is_some() && (f.folder || f.hash.is_some()))
            {
                actions.push("stage")
            }
            let mut row = json!({"path":path,"status":status,"reason":why,"folder":folder,"driveSize":g.and_then(|f|f.size),"svnSize":r.filter(|r|!r.folder).map(|r|r.size),"duplicate":duplicate,"actions":actions});
            if let Some(f) = g.filter(|_| !duplicate) {
                row["driveId"] = json!(f.id)
            }
            rows.push(row)
        }
        if self.scan(app).await? != (files.clone(), remote.clone()) {
            return Err(conflict());
        }
        let snapshot = hash(
            &serde_json::to_string(&(self.binding, &self.state["generation"], &files, &remote))
                .map_err(|_| upstream())?,
        );
        let backups = self.state["backups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| {
                b["path"]
                    .as_str()
                    .is_some_and(|p| !ignored(&self.exclude, p, false))
            })
            .map(|b| json!({"id":b["id"],"path":b["path"],"at":b["at"]}))
            .collect::<Vec<_>>();
        let staged = self.state["staged"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|s| {
                let stale = !files
                    .iter()
                    .any(|f| s["id"] == f.id && s["version"] == json!(f.version))
                    || s["etag"]
                        != json!(remote
                            .iter()
                            .find(|r| s.get("from").unwrap_or(&s["target"]).as_str()
                                == Some(r.path.as_str()))
                            .map(|r| &r.etag));
                let mut row = json!({"path":s["path"],"target":s["target"],"stale":stale});
                if let Some(v) = s.get("from") {
                    row["from"] = v.clone()
                }
                row
            })
            .collect::<Vec<_>>();
        Ok(Comparison {
            files,
            remote,
            baseline,
            output: json!({"snapshot":snapshot,"rows":rows,"backups":backups,"staged":staged,"writable":self.drive.write}),
        })
    }
}

impl Link {
    async fn receive(
        &self,
        app: &Server,
        r: &Remote,
        dirs: &mut HashMap<String, String>,
    ) -> Result<()> {
        let path = norm(&r.path);
        let (prefix, title) = path.rsplit_once('/').unwrap_or(("", &path));
        let parent = dirs.get(prefix).ok_or_else(conflict)?.clone();
        let current = self.drive.chain(app, &self.folder, &parent).await?;
        let actual = current
            .iter()
            .skip(1)
            .map(|v| string(&v["name"]))
            .collect::<Result<Vec<_>>>()?
            .join("/");
        if norm(&actual) != prefix
            || self
                .drive
                .chain(app, &self.root, &self.folder)
                .await?
                .is_empty()
        {
            return Err(conflict());
        }
        let data = if r.folder {
            None
        } else {
            Some(Bytes::from(self.read(app, r).await?))
        };
        let sha = data.as_ref().map(|b| format!("{:x}", Sha256::digest(b)));
        let q = Args {
            root: Some(self.root.clone()),
            folder: Some(parent.clone()),
            name: Some(title.into()),
            ..Default::default()
        };
        let result = self
            .drive
            .create(app, &q, &json!({"parent":parent,"name":title}), data)
            .await?;
        let id = string(&result["id"])?;
        let f = request(
            app.http
                .get(self.drive.base(id)?)
                .bearer_auth(&self.drive.access)
                .query(&[("fields", format!("{FIELDS},sha256Checksum"))]),
        )
        .await?;
        self.drive.verify(&f)?;
        if f["id"] != id
            || f["name"] != title
            || self.drive.parent(&f) != Some(&parent)
            || self.drive.folder(&f) != r.folder
            || sha.is_some_and(|s| f["sha256Checksum"] != s)
        {
            return Err(conflict());
        }
        if r.folder {
            dirs.insert(path, id.into());
        }
        Ok(())
    }
    async fn apply(
        &self,
        app: &Server,
        a: &mut management::Account,
        v: &Value,
        c: Comparison,
    ) -> Result<Value> {
        let choices = v["choices"].as_array().ok_or_else(bad)?;
        if v["snapshot"] != c.output["snapshot"] {
            return Err(conflict());
        }
        let mut seen = HashSet::new();
        let mut staged = self.state["staged"].as_array().cloned().unwrap_or_default();
        let rows = c.output["rows"].as_array().ok_or_else(conflict)?;
        let mut n = 0;
        for choice in choices {
            let p = choice["path"].as_str().ok_or_else(bad)?;
            if !seen.insert(p) {
                return Err(conflict());
            }
            if choice["action"] == "unstage" {
                if !staged.iter().any(|s| s["path"] == p) {
                    return Err(conflict());
                }
                continue;
            }
            let row = rows.iter().find(|r| r["path"] == p).ok_or_else(conflict)?;
            if !row["actions"]
                .as_array()
                .is_some_and(|ops| ops.contains(&choice["action"]))
            {
                return Err(conflict());
            }
            if choice["action"] == "receive" {
                if !self.drive.write {
                    return Err(denied());
                }
                n += row["svnSize"].as_u64().unwrap_or(0);
            }
        }
        if n > 3 * MAX as u64 {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        let mut dirs = HashMap::from([(String::new(), self.folder.clone())]);
        for f in c.files.iter().filter(|f| f.folder && f.reason.is_none()) {
            if dirs.insert(norm(&f.path), f.id.clone()).is_some() {
                return Err(conflict());
            }
        }
        let mut results = Vec::new();
        for choice in choices {
            let p = choice["path"].as_str().ok_or_else(bad)?;
            let mut result = choice.clone();
            result["ok"] = json!(true);
            if choice["action"] == "receive" {
                let r = c
                    .remote
                    .iter()
                    .find(|r| norm(&r.path) == p)
                    .ok_or_else(conflict)?;
                if self.receive(app, r, &mut dirs).await.is_err() {
                    result["ok"] = json!(false);
                    result["message"] =
                        json!("Google Drive 저장 결과를 확인한 뒤 다시 비교하세요.");
                }
            } else {
                staged.retain(|s| s["path"] != p);
                if choice["action"] == "stage" {
                    let f = c
                        .files
                        .iter()
                        .find(|f| norm(&f.path) == p)
                        .ok_or_else(conflict)?;
                    let mut item = json!({"path":p,"id":f.id,"version":f.version,"folder":f.folder,"target":p});
                    if let Some(r) = c.remote.iter().find(|r| norm(&r.path) == p) {
                        item["etag"] = json!(r.etag)
                    }
                    staged.push(item);
                }
            }
            results.push(result)
        }
        let mut state = self.state.clone();
        state["staged"] = json!(staged);
        let n=sqlx::query("UPDATE google_svn_binding SET sync_state=$1 WHERE id=$2 AND drive_id=$3 AND root_id=$4 AND sync_state=$5").bind(state).bind(self.binding).bind(self.drive.id).bind(&self.root).bind(&self.state).execute(&mut *a.tx).await?;
        if n.rows_affected() != 1 {
            return Err(conflict());
        }
        Ok(json!({"results":results}))
    }
}

struct Task {
    owner: String,
    value: Value,
}
static TASKS: LazyLock<Mutex<HashMap<Uuid, Task>>> = LazyLock::new(Default::default);
static SLOTS: Semaphore = Semaphore::const_new(3);

async fn execute(
    app: App,
    h: HeaderMap,
    id: Uuid,
    binding: Uuid,
    q: Args,
    v: Value,
    apply: bool,
) -> Result<Value> {
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let mut a = management::member(&app, &h, false).await?;
    let link = Link::load(&app, &mut a, id, &q, binding, apply).await?;
    let mut comparison = timeout(Duration::from_secs(90), link.compare(&app))
        .await
        .map_err(|_| upstream())??;
    let result = if apply {
        link.apply(&app, &mut a, &v, comparison).await?
    } else {
        let at:String=sqlx::query_scalar(r#"UPDATE google_svn_binding SET checked_at=now(),baseline=$1 WHERE id=$2 AND drive_id=$3 AND root_id=$4 AND sync_state=$5 AND baseline=$6 RETURNING to_char(checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#)
            .bind(json!(comparison.baseline)).bind(binding).bind(id).bind(&link.root).bind(&link.state).bind(&link.base).fetch_one(&mut *a.tx).await?;
        comparison.output["checkedAt"] = json!(at);
        comparison.output
    };
    a.tx.commit().await?;
    Ok(result)
}
pub(super) async fn handle(
    State(app): State<App>,
    h: HeaderMap,
    Path((id, binding)): Path<(Uuid, Uuid)>,
    Query(mut q): Query<Args>,
    path: MatchedPath,
    body: Bytes,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let apply = path.as_str().ends_with("/apply");
    let v: Value = if apply {
        serde_json::from_slice(&body).map_err(|_| bad())?
    } else {
        Value::Null
    };
    if apply
        && (v.as_object().is_none_or(|o| o.len() != 2)
            || v["snapshot"].as_str().is_none_or(|s| {
                s.len() != 64
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            || v["choices"].as_array().is_none_or(|items| {
                items.is_empty()
                    || items.len() > 100
                    || items.iter().any(|c| {
                        c.as_object().is_none_or(|o| o.len() != 2)
                            || c["path"]
                                .as_str()
                                .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 2048)
                            || !matches!(
                                c["action"].as_str(),
                                Some("stage" | "unstage" | "receive")
                            )
                    })
            }))
    {
        return Err(bad());
    }
    let root = selected(&roots(&mut a, id).await?, &q)?;
    sqlx::query("SELECT 1 FROM google_svn_binding WHERE drive_id=$1 AND id=$2 AND root_id=$3")
        .bind(id)
        .bind(binding)
        .bind(&root)
        .fetch_one(&mut *a.tx)
        .await?;
    let owner = hash(&json!([a.uid, id, root, cookie(&h)?]).to_string());
    q.root = Some(root);
    a.tx.commit().await?;
    let request = header(&h, "x-cibo-sync-task");
    if path.as_str().ends_with("/task") || apply && request.is_some() {
        let mut jobs = TASKS.lock().map_err(|_| upstream())?;
        jobs.retain(|_, j| {
            j.value["finished"]
                .as_u64()
                .is_none_or(|t| clock() < t + 900000)
        });
        let previous = jobs
            .get(&binding)
            .filter(|j| j.owner == owner)
            .map(|j| j.value.clone())
            .unwrap_or_default();
        if !apply {
            return Ok(private(json!({"task":previous})));
        }
        let key = Uuid::parse_str(request.ok_or_else(bad)?).map_err(|_| bad())?;
        if previous["id"] == json!(key) {
            return Ok((Code::ACCEPTED, private(json!({"task":previous}))).into_response());
        }
        if jobs
            .get(&binding)
            .is_some_and(|j| j.value["status"] == "running")
        {
            return Err(conflict());
        }
        if jobs.len() >= 64
            || jobs
                .values()
                .filter(|j| j.value["status"] == "running")
                .count()
                >= 3
        {
            return Err(Error(Code::TOO_MANY_REQUESTS));
        }
        let task = json!({"id":key,"status":"running","choices":v["choices"],"started":clock(),"phase":"checking","index":0,"results":[]});
        jobs.insert(
            binding,
            Task {
                owner,
                value: task.clone(),
            },
        );
        tokio::spawn(async move {
            let result = timeout(
                Duration::from_secs(180),
                execute(app, h, id, binding, q, v, true),
            )
            .await;
            if let Ok(mut map) = TASKS.lock() {
                if let Some(job) = map.get_mut(&binding) {
                    let t = &mut job.value;
                    if let Ok(Ok(r)) = result {
                        t["results"] = r["results"].clone();
                        let rows = r["results"].as_array().unwrap();
                        let ok = rows.iter().filter(|c| c["ok"] == true).count();
                        t["index"] = json!(rows.len());
                        t["status"] = json!(if ok == rows.len() {
                            "done"
                        } else if ok > 0 {
                            "partial"
                        } else {
                            "failed"
                        });
                    } else {
                        t["status"] = json!("failed");
                        t["error"] = json!("처리 결과를 확인할 수 없습니다. 다시 비교하세요.")
                    }
                    t["finished"] = json!(clock());
                }
            }
        });
        return Ok((Code::ACCEPTED, private(json!({"task":task}))).into_response());
    }
    Ok(private(execute(app, h, id, binding, q, v, apply).await?))
}

// Preview-only in the standalone candidate. Never convert review IDs into
// permission to submit, or acknowledge an unverified repository change.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewOptions {
    file_ids: Option<Vec<String>>,
    include_outgoing: Option<bool>,
}
pub(super) async fn review(
    State(app): State<App>,
    h: HeaderMap,
    Path((drive, binding, action)): Path<(Uuid, Uuid, String)>,
    Query(q): Query<Args>,
    body: Bytes,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let scope = cookie(&h)?;
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    match action.as_str() {
        "preview" => {
            let opt: ReviewOptions = serde_json::from_slice(&body).map_err(|_| bad())?;
            let l = Link::load(&app, &mut a, drive, &q, binding, true).await?;
            let plan = prepare(&app, &mut a, &l, opt, &scope).await?;
            a.tx.commit().await?;
            Ok(private(remember(plan)?))
        }
        "approve" => {
            let input: Approval = serde_json::from_slice(&body).map_err(|_| conflict())?;
            let job = approve(&app, a, drive, &q, binding, &scope, &scope, input, None).await?;
            Ok((Code::ACCEPTED, Json(json!({"job":job}))).into_response())
        }
        "verify" => {
            let job = reconcile(&app, &mut a, drive, &q, binding, None).await?;
            a.tx.commit().await?;
            Ok((Code::ACCEPTED, Json(json!({"job":job}))).into_response())
        }
        _ => Err(missing()),
    }
}
async fn prepare(
    app: &Server,
    a: &mut management::Account,
    l: &Link,
    opt: ReviewOptions,
    scope: &str,
) -> Result<Plan> {
    let binding = l.binding;
    if opt.file_ids.as_ref().is_some_and(|ids| {
        ids.is_empty() || ids.len() > 100 || ids.iter().any(|id| valid(id, true).is_err())
    }) {
        return Err(bad());
    }
    let (uuid, rev) = dav::repository_info(app, a, l.svn, &l.dir).await?;
    let revision = rev.ok_or_else(upstream)?;
    let (address, author): (String, String) = sqlx::query_as(
        "SELECT address,username FROM personal_svn_connection WHERE id=$1 AND account_id=$2",
    )
    .bind(l.svn)
    .bind(a.uid)
    .fetch_one(&mut *a.tx)
    .await?;
    let target = hash(&json!([binding, address, l.dir, uuid]).to_string());
    let grant = hash(&json!([target, a.uid, l.folder, l.svn, author]).to_string());
    let enabled = l
        .state
        .get("commitGrant")
        .map(|v| *v == grant)
        .unwrap_or_else(|| {
            env::var("CIBO_GOOGLE_SVN_COMMIT_TARGET")
                .unwrap_or_default()
                .split(',')
                .any(|s| s == target)
        });
    if !enabled {
        return Err(denied());
    }
    let c = timeout(Duration::from_secs(90), l.compare(app))
        .await
        .map_err(|_| upstream())??;
    if dav::repository_info(app, a, l.svn, &l.dir).await? != (uuid, rev) {
        return Err(conflict());
    }
    let mut entries = Vec::new();
    let mut private_entries = vec![];
    let mut chosen = HashSet::new();
    for row in c.output["rows"].as_array().ok_or_else(conflict)? {
        let Some(id) = row["driveId"].as_str() else {
            continue;
        };
        let requested = opt
            .file_ids
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|v| v == id));
        let stage = c.output["staged"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["path"] == row["path"]);
        if !requested
            && (opt.file_ids.is_some() || stage.is_none() && opt.include_outgoing != Some(true))
        {
            continue;
        }
        if row["status"] != "send"
            || row["duplicate"] == true
            || stage.is_some_and(|s| s["stale"] == true)
            || !row["actions"].as_array().unwrap().contains(&json!("stage"))
        {
            if requested || stage.is_some() {
                return Err(conflict());
            }
            continue;
        }
        if row["driveSize"].as_u64().is_some_and(|n| n > MAX as u64) {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        let path = string(&row["path"])?;
        if path.contains('@') {
            return Err(conflict());
        }
        let mut item = json!({"path":path,"folder":row["folder"],"action":if row["svnSize"].is_null(){"add"}else{"modify"},"group":hash(id),"exported":false});
        if !row["svnSize"].is_null() {
            item["from"] = json!(path)
        }
        if let Some((parent, _)) = path.rsplit_once('/') {
            if !c.remote.iter().any(|r| r.folder && norm(&r.path) == parent) {
                item["reason"] = json!("상위 폴더 확인 필요")
            }
        }
        if row["folder"] == false {
            chosen.insert(id);
        }
        let file = c
            .files
            .iter()
            .find(|f| f.id == id && norm(&f.path) == path)
            .ok_or_else(conflict)?;
        let mut internal = item.clone();
        internal["id"] = json!(Uuid::new_v4());
        internal["driveId"] = json!(id);
        internal["version"] = json!(file.version);
        internal["hash"] = json!(file.hash);
        internal["size"] = json!(file.size);
        internal["put"] = json!(!file.folder);
        private_entries.push(internal);
        entries.push(item);
    }
    if opt
        .file_ids
        .as_ref()
        .is_some_and(|ids| ids.iter().any(|id| !chosen.contains(id.as_str())))
    {
        return Err(conflict());
    }
    if entries.len() > 1000 {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let view =
        json!({"review":Uuid::new_v4(),"revision":revision,"author":author,"entries":entries});
    let stamp = hash(
        &json!([
            grant,
            l.drive.identity,
            l.state,
            l.base,
            c.output["snapshot"],
            revision,
            entries
        ])
        .to_string(),
    );
    Ok(Plan {
        view,
        entries: private_entries,
        stamp,
        scope: scope.into(),
        owner: a.uid,
        binding,
        drive: l.drive.id,
        root: l.root.clone(),
        options: opt,
        target,
        expires: std::time::Instant::now() + Duration::from_secs(600),
    })
}

// Store a bounded, session-specific preview. Never accept paths, hashes or
// provider IDs from the approval request itself.
#[derive(Clone)]
struct Plan {
    view: Value,
    entries: Vec<Value>,
    stamp: String,
    target: String,
    scope: String,
    owner: Uuid,
    binding: Uuid,
    drive: Uuid,
    root: String,
    options: ReviewOptions,
    expires: std::time::Instant,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    review: Uuid,
    groups: Vec<String>,
    message: String,
    confirm_delete: bool,
}
static PLANS: LazyLock<Mutex<HashMap<Uuid, Plan>>> = LazyLock::new(Default::default);
fn remember(p: Plan) -> Result<Value> {
    let id = records::id(&p.view["review"])?;
    let mut store = PLANS.lock().map_err(|_| conflict())?;
    store.retain(|_, plan| plan.expires > std::time::Instant::now());
    if store.len() >= 32
        || p.entries.len() + store.values().map(|v| v.entries.len()).sum::<usize>() > 2000
    {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    let out = p.view.clone();
    store.insert(id, p);
    Ok(out)
}
fn select(p: &Plan, input: &Approval) -> Result<Vec<Value>> {
    if input.message.trim().is_empty()
        || input.message.contains('\0')
        || input.message.encode_utf16().count() > 1000
        || !(1..=100).contains(&input.groups.len())
    {
        return Err(conflict());
    }
    let groups = input
        .groups
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let entries = p
        .entries
        .iter()
        .filter(|e| e["group"].as_str().is_some_and(|g| groups.contains(g)))
        .cloned()
        .collect::<Vec<_>>();
    if entries.len() != input.groups.len()
        || groups.len() != entries.len()
        || entries.iter().any(|e| {
            !e["reason"].is_null()
                || !matches!(e["action"].as_str(), Some("add" | "modify"))
                || e["action"] == "delete" && !input.confirm_delete
        })
    {
        return Err(conflict());
    }
    Ok(entries)
}
fn held(n: usize) -> Value {
    json!({"phase":"결과 확인","done":n,"total":n,"skipped":0,"error":"전송 여부가 불확실합니다. 재전송하지 말고 결과 확인을 실행하세요."})
}

#[allow(clippy::too_many_arguments)]
async fn approve(
    app: &Server,
    mut a: management::Account,
    drive: Uuid,
    q: &Args,
    binding: Uuid,
    scope: &str,
    session: &str,
    input: Approval,
    token: Option<&str>,
) -> Result<Value> {
    let p = PLANS
        .lock()
        .map_err(|_| conflict())?
        .get(&input.review)
        .filter(|p| {
            p.owner == a.uid
                && p.scope == scope
                && p.binding == binding
                && p.drive == drive
                && p.expires > std::time::Instant::now()
        })
        .cloned()
        .ok_or_else(conflict)?;
    let entries = select(&p, &input)?;
    let l = Link::load(app, &mut a, drive, q, binding, true).await?;
    if l.root != p.root
        || prepare(app, &mut a, &l, p.options.clone(), scope)
            .await?
            .stamp
            != p.stamp
    {
        return Err(conflict());
    }
    // No repository write or outbound file transfer is permitted by a test fixture.
    if env::var_os("CIBO_FIXTURE").is_some() {
        return Err(denied());
    }
    let mut files = HashMap::new();
    let mut size = 0usize;
    for entry in &entries {
        if entry["put"] != true {
            continue;
        }
        let id = string(&entry["driveId"])?;
        let len = entry["size"]
            .as_u64()
            .filter(|n| *n <= MAX as u64)
            .ok_or_else(conflict)? as usize;
        size += len;
        if size > 3 * MAX {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        let response = app
            .http
            .get(l.drive.base(id)?)
            .query(&[("alt", "media"), ("supportsAllDrives", "true")])
            .bearer_auth(&l.drive.access)
            .timeout(Duration::from_secs(35))
            .send()
            .await?
            .error_for_status()?;
        let bytes = auth::bytes(response, MAX).await?;
        if bytes.len() != len || entry["hash"] != format!("{:x}", Sha256::digest(&bytes)) {
            return Err(conflict());
        }
        files.insert(records::id(&entry["id"])?, bytes.to_vec());
    }
    if prepare(app, &mut a, &l, p.options.clone(), scope)
        .await?
        .stamp
        != p.stamp
        || p.expires <= std::time::Instant::now()
    {
        return Err(conflict());
    }
    if let Some(t) = token {
        sqlx::query("SELECT 1 FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND expry_dt>now() AND pkce_challenge IS NULL AND (service_scopes IS NULL OR service_scopes @> ARRAY['repository:read','repository:write','storage:read']::text[]) FOR SHARE")
            .bind(t).bind(a.uid).fetch_one(&mut *a.tx).await?;
    }
    sqlx::query("SELECT 1 FROM lgn_ssn WHERE ssn_tkn_sha256=$1 AND acnt_idntfr=$2 AND expry_dt>now() FOR SHARE").bind(session).bind(a.uid).fetch_one(&mut *a.tx).await?;
    let revision = p.view["revision"].as_i64().ok_or_else(conflict)?;
    let id = Uuid::new_v4();
    let at: String = sqlx::query_scalar(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&mut *a.tx)
    .await?;
    let record = json!({"id":id,"before":revision,"author":p.view["author"],"target":p.target,"entries":entries,"message":input.message.trim(),"at":at,"skipped":0,"runtime":"rust"});
    let row=sqlx::query("UPDATE google_svn_binding SET commit_log=jsonb_build_array($2::jsonb)||(commit_log - 19) WHERE id=$1 AND drive_id=$3 AND root_id=$4 AND sync_state=$5 AND (commit_log->0 IS NULL OR commit_log->0->>'revision' IS NOT NULL)").bind(binding).bind(&record).bind(drive).bind(&p.root).bind(&l.state).execute(&mut *a.tx).await?;
    if row.rows_affected() != 1
        || PLANS
            .lock()
            .map_err(|_| conflict())?
            .remove(&input.review)
            .is_none()
    {
        return Err(conflict());
    }
    // Commit the operation ID before launching svnmucc. Only verification may
    // follow a timeout, disconnected client, crash or missing receipt.
    a.tx.commit().await?;
    let _ = dav::pull::push::commit::submit(
        &l.login,
        &l.dir,
        id,
        revision,
        input.message.trim(),
        &entries,
        &files,
    )
    .await;
    drop(files);
    let result = async {
        let mut account = management::Account {
            uid: a.uid,
            space: a.space,
            tx: app.pool.begin().await?,
        };
        let job = reconcile(app, &mut account, drive, q, binding, Some(id)).await?;
        account.tx.commit().await?;
        Ok::<_, Error>(job)
    }
    .await;
    Ok(result.unwrap_or_else(|_| held(entries.len())))
}

async fn reconcile(
    app: &Server,
    a: &mut management::Account,
    drive: Uuid,
    q: &Args,
    binding: Uuid,
    expected: Option<Uuid>,
) -> Result<Value> {
    let l = Link::load(app, a, drive, q, binding, false).await?;
    let record: Option<Value> =
        sqlx::query_scalar("SELECT commit_log->0 FROM google_svn_binding WHERE id=$1")
            .bind(binding)
            .fetch_one(&mut *a.tx)
            .await?;
    let r = record.ok_or_else(conflict)?;
    let id = records::id(&r["id"])?;
    if expected.is_some_and(|v| v != id) || r["runtime"] != "rust" || !r["revision"].is_null() {
        return Err(conflict());
    }
    let (uuid, _) = dav::repository_info(app, a, l.svn, &l.dir).await?;
    let (address,author):(String,String)=sqlx::query_as("SELECT address,username FROM personal_svn_connection WHERE id=$1 AND account_id=$2 FOR SHARE").bind(l.svn).bind(a.uid).fetch_one(&mut *a.tx).await?;
    if r["target"] != hash(&json!([binding, address, l.dir, uuid]).to_string())
        || r["author"] != author
    {
        return Err(conflict());
    }
    let entries = r["entries"]
        .as_array()
        .filter(|v| (1..=100).contains(&v.len()))
        .ok_or_else(conflict)?;
    let base = r["before"].as_i64().ok_or_else(conflict)?;
    let Ok(Some(revision)) =
        dav::pull::push::commit::verify(&l.login, &l.dir, id, base, entries).await
    else {
        return Ok(held(entries.len()));
    };
    let remote = dav::pull::inventory(app, &l.login, &l.dir, false, true, |path, folder| {
        ignored(&l.exclude, path, folder)
    })
    .await?;
    let (repo, head) = dav::repository_info(app, a, l.svn, &l.dir).await?;
    if repo != uuid || head.is_none_or(|v| v < revision) {
        return Err(conflict());
    }
    let mut state = l.state;
    let mut baseline = l.base.as_array().cloned().ok_or_else(conflict)?;
    baseline.retain(|b| {
        !entries
            .iter()
            .any(|e| b["id"] == e["driveId"] || b["path"] == e["path"])
    });
    for key in ["exports", "staged"] {
        if let Some(rows) = state[key].as_array_mut() {
            rows.retain(|b| !entries.iter().any(|e| b["id"] == e["driveId"]));
        }
    }
    state["generation"] = json!(Uuid::new_v4());
    if head == Some(revision) {
        for e in entries {
            let item = remote
                .iter()
                .find(|f| e["path"] == norm(&f.path) && e["folder"] == f.folder)
                .ok_or_else(conflict)?;
            baseline.push(json!({"id":e["driveId"],"path":e["path"],"hash":e["hash"],"folder":item.folder,"etag":item.etag}));
        }
    }
    let updated=sqlx::query("UPDATE google_svn_binding SET baseline=$2,sync_state=$3,commit_log=jsonb_set(commit_log,'{0,revision}',to_jsonb($4::bigint)),checked_at=NULL WHERE id=$1 AND commit_log->0=$5")
        .bind(binding).bind(json!(baseline)).bind(state).bind(revision).bind(&r).execute(&mut *a.tx).await?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    Ok(
        json!({"phase":"결과 확인","done":entries.len(),"total":entries.len(),"skipped":0,"revision":revision}),
    )
}

pub(crate) async fn proposal(
    app: &Server,
    uid: Uuid,
    space: i32,
    current: &Value,
    binding: Uuid,
    request: Option<(Uuid, Vec<String>)>,
) -> Result<Value> {
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let mut a = management::Account {
        uid,
        space: Some(space),
        tx: app.pool.begin().await?,
    };
    let q = Args {
        root: Some(string(&current["root"])?.into()),
        ..Default::default()
    };
    let drive = records::id(&current["drive"])?;
    let l = Link::load(app, &mut a, drive, &q, binding, request.is_some()).await?;
    if let Some((id, file_ids)) = request {
        let options = ReviewOptions {
            file_ids: Some(file_ids),
            include_outgoing: None,
        };
        let p = prepare(app, &mut a, &l, options, &format!("proposal:{id}")).await?;
        if p.entries.is_empty()
            || p.entries.len() > 100
            || p.entries
                .iter()
                .any(|e| e.get("reason").is_some() || e["folder"] != false)
        {
            return Err(conflict());
        }
        a.tx.commit().await?;
        remember(p)
    } else {
        let c = timeout(Duration::from_secs(90), l.compare(app))
            .await
            .map_err(|_| upstream())??;
        let at:String=sqlx::query_scalar("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')").fetch_one(&mut *a.tx).await?;
        a.tx.commit().await?;
        Ok(json!({"rows":c.output["rows"],"hasExclusions":!l.exclude.is_empty(),"checkedAt":at}))
    }
}
pub(crate) struct Confirmation<'a> {
    pub(crate) id: Uuid,
    pub(crate) review: Uuid,
    pub(crate) message: String,
    pub(crate) version: &'a str,
}
pub(crate) async fn confirm(
    app: &Server,
    h: &HeaderMap,
    uid: Uuid,
    token: &str,
    input: Confirmation<'_>,

) -> Result<Value> {
    let Confirmation { id, review, message, version } = input;
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let mut a = management::member(app, h, false).await?;
    let plan = PLANS
        .lock()
        .map_err(|_| conflict())?
        .get(&review)
        .cloned()
        .ok_or_else(conflict)?;
    if uid != a.uid || plan.owner != uid || plan.scope != format!("proposal:{id}") {
        return Err(missing());
    }
    sqlx::query("SELECT 1 FROM google_svn_binding WHERE id=$1 AND xmin::text=$2 AND mcp_review_label IS NOT NULL FOR UPDATE").bind(plan.binding).bind(version).fetch_one(&mut *a.tx).await?;
    let groups = plan
        .entries
        .iter()
        .map(|e| string(&e["group"]).map(str::to_owned))
        .collect::<Result<Vec<_>>>()?;
    let q = Args {
        root: Some(plan.root),
        ..Default::default()
    };
    approve(
        app,
        a,
        plan.drive,
        &q,
        plan.binding,
        &plan.scope,
        &cookie(h)?,
        Approval {
            review,
            groups,
            message,
            confirm_delete: false,
        },
        Some(token),
    )
    .await
}
