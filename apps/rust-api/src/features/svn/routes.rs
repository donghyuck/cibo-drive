// MCP can prepare and request approval only. The browser must confirm the
// exact bound snapshot before any repository write.
use crate::cloud::bindings::sync;
use crate::*;
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    time::Instant,
};
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct Proposal {
    owner: Uuid,
    token: String,
    binding: Uuid,
    grant: Value,
    until: Instant,
    expires: String,
    details: Value,
    review: Option<Uuid>,
    job: Option<Value>,
    state: &'static str,
}
pub type Store = Mutex<HashMap<Uuid, Proposal>>;
fn bad() -> Error {
    Error(Code::BAD_REQUEST)
}
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
async fn grant(a: &mut Actor, token: &str, binding: Uuid) -> Result<Value> {
    sqlx::query_scalar("SELECT jsonb_build_object('label',b.mcp_review_label,'directory',b.directory,'drive',d.id,
       'root',b.root_id,'folder',b.folder_id,'svn',s.id,'version',b.xmin::text,'baseline',b.baseline)
       FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id
       JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
       JOIN mcp_acs_tkn t ON t.acnt_idntfr=d.account_id JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr)
       WHERE b.id=$1 AND d.account_id=$2 AND d.provider='google' AND b.mcp_review_label IS NOT NULL
       AND t.tkn_sha256=$3 AND t.doc_space_idntfr=$4 AND t.expry_dt>now() AND t.pkce_challenge IS NULL
       AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id)))")
       .bind(binding).bind(a.uid).bind(token).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(missing)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    google: Vec<File>,
    svn: Vec<File>,
    checked_at: String,
    revision: Value,
    author: String,
    has_exclusions: bool,
}
#[derive(Deserialize)]
struct File {
    path: String,
    id: Option<String>,
    folder: bool,
    size: Option<u64>,
    hash: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    path: String,
    folder: bool,
    status: String,
    reason: String,
    drive_size: Option<u64>,
    svn_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    drive_id: Option<String>,
    duplicate: bool,
}
fn index(files: &[File]) -> Result<BTreeMap<&str, &File>> {
    let mut map = BTreeMap::new();
    for f in files {
        if map.insert(f.path.as_str(), f).is_some()
            || f.path.len() > 2048
            || f.path.split('/').any(|p| {
                p.is_empty()
                    || p.starts_with('.')
                    || p.contains('\\')
                    || p.chars().any(char::is_control)
            })
            || (!f.folder
                && (f.size.is_none()
                    || f.hash.as_ref().is_none_or(|s| {
                        s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit())
                    })))
        {
            return Err(conflict());
        }
    }
    Ok(map)
}
fn compare(s: &Snapshot, baseline: &Value) -> Result<Vec<Change>> {
    let drive = index(&s.google)?;
    let svn = index(&s.svn)?;
    let prior: Vec<File> = serde_json::from_value(baseline.clone()).map_err(|_| conflict())?;
    let mut paths: Vec<_> = drive
        .keys()
        .chain(svn.keys())
        .copied()
        .chain(prior.iter().map(|p| p.path.as_str()))
        .collect();
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    paths.dedup();
    if paths.len() > 3000 {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let mut rows = vec![];
    for path in paths {
        let left = drive.get(path).copied();
        let right = svn.get(path).copied();
        let old = prior.iter().find(|f| f.path == path);
        let file = left.or(right).or(old).ok_or_else(conflict)?;
        let (status, reason) = match (left, right) {
            (Some(g), _)
                if prior
                    .iter()
                    .any(|p| p.id.is_some() && p.id == g.id && p.path != g.path) =>
            {
                ("check", "Google Drive 경로 변경 확인 필요")
            }
            _ if old.is_some_and(|p| {
                left.is_none_or(|g| g.id != p.id || g.folder != p.folder) || right.is_none()
            }) =>
            {
                ("check", "이동·삭제 또는 접근 권한 확인 필요")
            }
            (None, Some(_)) => ("receive", "SVN에만 있음"),
            (Some(_), None) => ("send", "Google Drive에만 있음"),
            (Some(g), Some(r)) if g.folder != r.folder => ("check", "파일과 폴더가 겹침"),
            (Some(g), Some(r)) if g.hash == r.hash => {
                if g.size != r.size {
                    return Err(conflict());
                }
                ("same", "동일")
            }
            (Some(g), Some(r)) => match old {
                None => ("check", "내용 다름"),
                Some(p) if p.hash == g.hash => ("receive", "SVN 수정"),
                Some(p) if p.hash == r.hash => ("send", "Google Drive 수정"),
                _ => ("check", "양쪽 수정"),
            },
            _ => return Err(conflict()),
        };
        rows.push(Change {
            path: path.into(),
            status: status.into(),
            reason: reason.into(),
            folder: file.folder,
            drive_size: left.and_then(|x| x.size),
            svn_size: right.and_then(|x| x.size),
            drive_id: left.and_then(|x| x.id.clone()),
            duplicate: false,
        });
    }
    Ok(rows)
}
fn summarize(binding: Uuid, s: &Snapshot, rows: &[Change], args: &Value) -> Result<Value> {
    let terms: Vec<String> =
        serde_json::from_value(args.get("focus").cloned().unwrap_or(json!([])))
            .map_err(|_| bad())?;
    let terms: Vec<_> = terms.iter().map(|s| s.trim().to_lowercase()).collect();
    let offset = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .ok_or_else(bad)? as usize;
    if offset > 3000
        || terms.len() > 12
        || terms
            .iter()
            .any(|s| s.is_empty() || s.encode_utf16().count() > 256)
    {
        return Err(bad());
    }
    let snapshot = hash(&serde_json::to_string(&(binding, &terms, rows)).map_err(|_| conflict())?);
    if (offset > 0 || args.get("snapshot").is_some()) && args["snapshot"] != snapshot {
        return Err(conflict());
    }
    let mut counts = json!({"check":0,"send":0,"receive":0,"same":0});
    let mut changes = vec![];
    let mut related = 0;
    for r in rows {
        counts[r.status.as_str()] =
            json!(counts[r.status.as_str()].as_u64().unwrap_or_default() + 1);
        if r.status == "same" {
            continue;
        }
        let relevant = terms.iter().any(|q| r.path.to_lowercase().contains(q));
        if relevant {
            related += 1;
        }
        let priority = match r.status.as_str() {
            "check" => 0,
            "receive" => 1,
            _ => 2,
        };
        changes.push((!relevant,priority,json!({"path":r.path,"folder":r.folder,"status":r.status,"reason":r.reason,"relevant":relevant})));
    }
    changes.sort_by_key(|x| (x.0, x.1));
    let total = changes.len();
    let limit = if offset < related || (!terms.is_empty() && args.get("snapshot").is_none()) {
        related
    } else {
        total
    };
    let mut items = vec![];
    let mut bytes = 0;
    for (_, _, item) in changes.into_iter().take(limit).skip(offset).take(30) {
        bytes += item.to_string().len();
        if bytes > 12000 && !items.is_empty() {
            break;
        }
        items.push(item);
    }
    let next = offset + items.len();
    Ok(
        json!({"bindingId":binding,"checkedAt":s.checked_at,"hasExclusions":s.has_exclusions,"counts":counts,
       "related":related,"totalChanges":total,"items":items,"snapshot":snapshot,"nextOffset":(next<total).then_some(next),"excludesHidden":true}),
    )
}
async fn snapshot(app: &Server, id: Uuid) -> Result<Snapshot> {
    let port = env::var("CIBO_SVN_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|v| *v > 0)
        .ok_or(Error(Code::SERVICE_UNAVAILABLE))?;
    let mut response = app
        .http
        .get(format!("http://127.0.0.1:{port}/snapshots/{id}"))
        .timeout(Duration::from_secs(10))
        .send()
        .await?
        .error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > 4194304 {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| Error(Code::BAD_GATEWAY))
}
fn same_grant(actual: &Value, expected: &Value, submitted: bool) -> bool {
    actual == expected
        || submitted
            && ["label", "directory", "drive", "root", "folder", "svn"]
                .iter()
                .all(|&k| actual[k] == expected[k])
}
async fn progress(app: &Server, a: &mut Actor, id: Uuid, op: &str) -> Result<Value> {
    let p = app
        .proposals
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or_else(missing)?;
    let web = matches!(op, "inspect" | "reject");
    if p.owner != a.uid
        || (!web && p.token != a.digest)
        || p.until <= Instant::now()
        || !same_grant(
            &grant(a, &p.token, p.binding).await?,
            &p.grant,
            p.job.is_some(),
        )
    {
        return Err(missing());
    }
    let mut store = app.proposals.lock().await;
    let item = store.get_mut(&id).ok_or_else(missing)?;
    if item.until <= Instant::now() || web && item.state == "prepared" {
        return Err(missing());
    }
    if op == "reject" {
        if item.state != "awaiting_approval" {
            return Err(conflict());
        }
        item.state = "rejected";
    }
    let approval = op == "approve_google_svn_commit";
    if approval && item.state == "prepared" {
        item.state = "awaiting_approval";
    }
    let mut v = json!({"state":item.state,"expiresAt":item.expires});
    if let Some(job) = &item.job {
        v["job"] = job.clone();
    }
    if approval && item.state == "awaiting_approval" {
        v["requiresBrowserApproval"] = json!(true);
        v["approvalUrl"] = json!(format!("{}/?svnReview={id}", cloud_auth::origin()));
    }
    if op == "inspect" {
        v.as_object_mut()
            .unwrap()
            .extend(item.details.as_object().unwrap().clone());
    }
    Ok(v)
}
pub async fn call(app: &Server, a: &mut Actor, op: &str, args: &Value) -> Result<Value> {
    if matches!(
        op,
        "approve_google_svn_commit" | "get_google_svn_commit_status"
    ) {
        return progress(app, a, records::id(&args["requestId"])?, op).await;
    }
    let binding = records::id(&args["bindingId"])?;
    let token = a.digest.clone();
    let current = grant(a, &token, binding).await?;
    let fixture = env::var_os("CIBO_FIXTURE").is_some()
        && env::var("CIBO_SVN_PORT").is_ok_and(|s| !s.is_empty());
    let (data, rows) = if fixture {
        let data = snapshot(app, binding).await?;
        let rows = compare(&data, &current["baseline"])?;
        (data, rows)
    } else {
        let info = sync::proposal(app, a.uid, a.space, &current, binding, None).await?;
        let rows: Vec<Change> =
            serde_json::from_value(info["rows"].clone()).map_err(|_| conflict())?;
        let data = Snapshot {
            google: vec![],
            svn: vec![],
            checked_at: info["checkedAt"].as_str().ok_or_else(conflict)?.into(),
            revision: Value::Null,
            author: String::new(),
            has_exclusions: info["hasExclusions"] == true,
        };
        (data, rows)
    };
    if grant(a, &token, binding).await? != current {
        return Err(missing());
    }
    if op == "review_google_svn_changes" {
        return summarize(binding, &data, &rows, args);
    }
    if op != "prepare_google_svn_commit"
        || !a.allows(&["repository:read", "repository:write", "storage:read"])
    {
        return Err(missing());
    }
    let message = args["message"].as_str().ok_or_else(bad)?.trim();
    let ids = args["fileIds"].as_array().ok_or_else(bad)?;
    if message.is_empty()
        || message.encode_utf16().count() > 500
        || message
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
        || !(1..=20).contains(&ids.len())
    {
        return Err(bad());
    }
    let mut seen = HashSet::new();
    let mut entries = vec![];
    for id in ids {
        let key = id.as_str().ok_or_else(bad)?;
        if key.is_empty()
            || key.len() > 256
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            || !seen.insert(key)
        {
            return Err(bad());
        }
        let mut candidates = rows.iter().filter(|r| r.drive_id.as_deref() == Some(key));
        let file = candidates.next().ok_or_else(conflict)?;
        if candidates.next().is_some()
            || file.status != "send"
            || file.folder
            || rows
                .iter()
                .any(|r| r.status == "check" && file.path.starts_with(&format!("{}/", r.path)))
        {
            return Err(conflict());
        }
        entries.push(json!({"path":file.path,"folder":false,"action":if file.svn_size.is_none(){"add"}else{"modify"}}));
    }
    let id = Uuid::new_v4();
    let expires:String=sqlx::query_scalar("SELECT to_char((clock_timestamp()+interval '590 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')").fetch_one(&mut *a.tx).await?;
    let mut details = json!({"folder":current["label"],"directory":current["directory"],"revision":data.revision,"message":message,"entries":entries,"author":data.author});
    let review = if fixture {
        None
    } else {
        let selected = ids
            .iter()
            .map(|v| v.as_str().map(str::to_owned).ok_or_else(bad))
            .collect::<Result<Vec<_>>>()?;
        let view =
            sync::proposal(app, a.uid, a.space, &current, binding, Some((id, selected))).await?;
        if grant(a, &token, binding).await? != current {
            return Err(missing());
        }
        details["revision"] = view["revision"].clone();
        details["author"] = view["author"].clone();
        details["entries"] = json!(view["entries"]
            .as_array()
            .ok_or_else(conflict)?
            .iter()
            .map(|e| json!({"path":e["path"],"action":e["action"],"folder":e["folder"]}))
            .collect::<Vec<_>>());
        Some(records::id(&view["review"])?)
    };
    let mut store = app.proposals.lock().await;
    store.retain(|_, p| p.until > Instant::now());
    if store.len() >= 32 {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    store.insert(
        id,
        Proposal {
            owner: a.uid,
            token,
            binding,
            grant: current,
            until: Instant::now() + Duration::from_secs(590),
            expires: expires.clone(),
            details: details.clone(),
            state: "prepared",
            review,
            job: None,
        },
    );
    details.as_object_mut().unwrap().remove("author");
    details["requestId"] = json!(id);
    details["expiresAt"] = json!(expires);
    details["state"] = json!("prepared");
    Ok(details)
}
async fn inspect(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(progress(&app, &mut a, id, "inspect").await?))
}
async fn reject(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args["action"] == "reject" {
        return Ok(Json(progress(&app, &mut a, id, "reject").await?));
    }
    if args["action"] != "approve" {
        return Err(bad());
    }
    progress(&app, &mut a, id, "inspect").await?;
    let proposal = {
        let mut store = app.proposals.lock().await;
        let p = store.get_mut(&id).ok_or_else(missing)?;
        if p.state != "awaiting_approval" || p.until <= Instant::now() || p.review.is_none() {
            return Err(conflict());
        }
        p.state = "starting";
        p.clone()
    };
    drop(a);
    let outcome = sync::confirm(
        &app,
        &h,
        proposal.owner,
        &proposal.token,
        sync::Confirmation {
            id,
            review: proposal.review.ok_or_else(conflict)?,
            message: proposal.details["message"].as_str().ok_or_else(bad)?.into(),
            version: proposal.grant["version"].as_str().ok_or_else(conflict)?,
        },
    )
    .await;
    let mut store = app.proposals.lock().await;
    let item = store.get_mut(&id).ok_or_else(missing)?;
    let job = match outcome {
        Ok(v) => v,
        Err(e) => {
            item.state = "awaiting_approval";
            return Err(e);
        }
    };
    item.state = if job["revision"].is_number() {
        "completed"
    } else {
        "held"
    };
    item.job = Some(job.clone());
    Ok(Json(
        json!({"state":item.state,"expiresAt":item.expires,"job":job}),
    ))
}
pub fn routes() -> Router<App> {
    Router::new().route(
        "/api/personal-drives/google-commit-requests/{id}",
        get(inspect).post(reject),
    )
}
