use crate::*;
#[path = "gitlab/issue.rs"]
mod issue;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::HashSet;

#[derive(PartialEq, Eq)]
struct Project {
    id: i64,
    path: String,
    marker: String,
    origin: String,
    token: Option<String>,
}
async fn resolve(a: &mut Actor, binding: Uuid, ai: bool) -> Result<Project> {
    let (id,path,marker,origin,connection,user):(i64,String,String,String,Uuid,i64)=sqlx::query_as(
        "SELECT p.project_id,p.project_path,c.sealed_token,c.origin,c.id,c.user_id FROM gitlab_project p JOIN gitlab_connection c ON p.connection_id=c.id
         WHERE p.id=$1 AND c.account_id=$2 AND (p.space_id=NULLIF($3,0) OR p.space_id IS NULL)
         AND (NOT $4 OR (p.review_enabled AND EXISTS (
           SELECT FROM mcp_acs_tkn t WHERE t.tkn_sha256=$5 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0)
           AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))")
         .bind(binding).bind(a.uid).bind(a.space).bind(ai).bind(&a.digest).fetch_optional(&mut *a.tx).await?.ok_or(Error(Code::NOT_FOUND))?;
    let base = repositories::git_base(&origin)?;
    let token = if base.starts_with("https://") {
        if env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") {
            return Err(Error(Code::FORBIDDEN));
        }
        Some(cloud_auth::open(
            &repositories::git_aad(a.uid, connection, &origin, user),
            &marker,
        )?)
    } else {
        None
    };
    Ok(Project {
        id,
        path,
        marker,
        origin,
        token,
    })
}

fn bad() -> Error {
    Error(Code::BAD_REQUEST)
}
fn upstream() -> Error {
    Error(Code::BAD_GATEWAY)
}
impl Project {
    async fn get(
        &self,
        app: &Server,
        tail: &str,
        params: &[(&str, String)],
    ) -> Result<(Value, Option<u32>)> {
        let mut url = reqwest::Url::parse(&format!(
            "{}projects/{}/",
            repositories::git_base(&self.origin)?,
            self.id
        ))
        .map_err(|_| bad())?;
        {
            let mut path = url.path_segments_mut().map_err(|_| bad())?;
            path.pop_if_empty();
            if let Some((prefix, name)) = tail.split_once('|') {
                path.extend(prefix.split('/')).push(name);
            } else {
                path.extend(tail.split('/'));
            }
        }
        if !params.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(params.iter().map(|(k, v)| (*k, v.as_str())));
        }
        let mut b = app.http.get(url);
        if let Some(t) = &self.token {
            b = b.header("PRIVATE-TOKEN", t)
        }
        let mut res = b.timeout(Duration::from_secs(8)).send().await?;
        if !res.status().is_success() {
            return Err(upstream());
        }
        let next = res
            .headers()
            .get("x-next-page")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u32>().ok());
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await? {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(upstream());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((
            serde_json::from_slice(&bytes).map_err(|_| upstream())?,
            next,
        ))
    }
}
fn cut(s: &str, start: usize, len: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().skip(start).take(len).collect::<Vec<_>>())
}
fn present(item: &Value, kind: &str) -> Result<Value> {
    if !item.is_object() {
        return Err(upstream());
    }
    let mut out = json!({});
    for k in "id iid name path type title state status sha short_id ref created_at updated_at closed_at due_date committed_date source_branch target_branch slug file_path commit_id old_path new_path new_file renamed_file deleted_file collapsed too_large startline default protected".split_whitespace(){
        if item[k].is_string()||item[k].is_boolean()||item[k].is_number(){out[k]=item[k].clone();}
    }
    if kind == "branches" && item["commit"]["id"].is_string() {
        out["commit"] = item["commit"]["id"].clone();
    }
    if let Some(name) = item["author"]["name"]
        .as_str()
        .or(item["author_name"].as_str())
    {
        out["author"] = json!(name);
    }
    if kind != "file" {
        if let Some(text) = ["diff", "data", "description", "message", "content"]
            .iter()
            .find_map(|k| item[*k].as_str())
        {
            let part = cut(text, 0, if kind == "wiki" { 12000 } else { 2000 });
            out["truncated"] = json!(part != text);
            out["text"] = json!(part);
        }
    }
    Ok(out)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    binding_id: Uuid,
    kind: String,
    path: Option<String>,
    query: Option<String>,
    iid: Option<u64>,
    sha: Option<String>,
    page: Option<u32>,
    r#ref: Option<String>,
}
pub async fn read(app: &Server, a: &mut Actor, args: &Value, ai: bool) -> Result<Value> {
    let q: Read = serde_json::from_value(args.clone()).map_err(|_| bad())?;
    let page = q.page.unwrap_or(1);
    if !(1..=10000).contains(&page)
        || q.path.as_ref().is_some_and(|s| {
            s.len() > 1024
                || s.split('/').any(|p| matches!(p, "" | "." | ".."))
                || s.chars().any(|c| c.is_control() || c == '%' || c == '\\')
        })
        || [&q.query, &q.r#ref].iter().any(|s| {
            s.as_ref().is_some_and(|v| {
                v.trim().is_empty()
                    || v.encode_utf16().count() > 200
                    || v.chars().any(char::is_control)
            })
        })
    {
        return Err(bad());
    }
    let project = resolve(a, q.binding_id, ai).await?;
    let mut params = vec![("page", page.to_string()), ("per_page", "20".to_owned())];
    let kind = q.kind.as_str();
    let mut add = |key: &'static str, value: &Option<String>| {
        if let Some(v) = value {
            params.push((key, v.clone()));
        }
    };
    let tail = match kind {
        "branches" => {
            add("search", &q.query);
            "repository/branches".into()
        }
        "tree" => {
            add("ref", &q.r#ref);
            add("path", &q.path);
            "repository/tree".into()
        }
        "search" if q.query.is_some() => {
            add("scope", &Some("blobs".into()));
            add("search", &q.query);
            add("ref", &q.r#ref);
            "search".into()
        }
        "commits" => {
            add("ref_name", &q.r#ref);
            add("path", &q.path);
            "repository/commits".into()
        }
        "diff" | "commit" => {
            let sha = q
                .sha
                .as_ref()
                .filter(|v| (7..=64).contains(&v.len()) && v.bytes().all(|c| c.is_ascii_hexdigit()))
                .ok_or_else(bad)?;
            format!(
                "repository/commits/{sha}{}",
                if kind == "diff" { "/diff" } else { "" }
            )
        }
        "issues" | "merge_requests" => {
            add("search", &q.query);
            kind.to_owned()
        }
        "pipelines" => {
            add("ref", &q.r#ref);
            kind.to_owned()
        }
        "issue" | "merge_request" | "pipeline" => format!(
            "{kind}s/{}",
            q.iid
                .filter(|i| (1..=9007199254740991).contains(i))
                .ok_or_else(bad)?
        ),
        "wikis" => {
            add("with_content", &Some("false".into()));
            kind.to_owned()
        }
        "file" | "wiki" => {
            let path = q.path.as_deref().ok_or_else(bad)?;
            if kind == "file" {
                add("ref", &Some(q.r#ref.clone().unwrap_or("HEAD".into())));
            }
            format!(
                "{}|{path}",
                if kind == "file" {
                    "repository/files"
                } else {
                    "wikis"
                }
            )
        }
        _ => return Err(bad()),
    };
    let (body, next) = project.get(app, &tail, &params).await?;
    if resolve(a, q.binding_id, ai).await? != project {
        return Err(Error(Code::NOT_FOUND));
    }
    let many = body.is_array();
    let rows = body
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(&body));
    if rows.len() > 20 {
        return Err(upstream());
    }
    let mut items = rows
        .iter()
        .map(|r| present(r, kind))
        .collect::<Result<Vec<_>>>()?;
    let mut next_page = if many {
        next.or((items.len() == 20).then_some(page + 1))
    } else {
        None
    };
    if kind == "file" {
        if many || body["encoding"] != "base64" || body["file_path"].as_str() != q.path.as_deref() {
            return Err(upstream());
        }
        let data = STANDARD
            .decode(
                body["content"]
                    .as_str()
                    .ok_or_else(upstream)?
                    .replace(['\n', '\r'], ""),
            )
            .map_err(|_| upstream())?;
        if body["size"] != json!(data.len())
            || body
                .get("content_sha256")
                .is_some_and(|v| *v != json!(format!("{:x}", Sha256::digest(&data))))
        {
            return Err(upstream());
        }
        let s = std::str::from_utf8(&data)
            .ok()
            .filter(|s| !s.contains('\0'))
            .ok_or(Error(Code::UNSUPPORTED_MEDIA_TYPE))?;
        items[0]["text"] = json!(cut(s, (page as usize - 1) * 12000, 12000));
        next_page = (s.encode_utf16().count() > page as usize * 12000).then_some(page + 1);
    }
    Ok(json!({"items":items,"nextPage":next_page}))
}
pub async fn web(
    State(app): State<App>,
    h: HeaderMap,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(read(&app, &mut a, &args, false).await?))
}

async fn pipeline(project: &Project, app: &Server, id: u64) -> Result<Value> {
    let tail = format!("pipelines/{id}");
    let (row, _) = project.get(app, &tail, &[]).await?;
    let invalid =
        |reason: &str| json!({"stage":"pipeline","state":"lookup_failed","reason":reason});
    if row["id"] != json!(id) {
        return Ok(invalid("identity_mismatch"));
    }
    report(project, app, id, &row).await
}
async fn report(project: &Project, app: &Server, id: u64, row: &Value) -> Result<Value> {
    let tail = format!("pipelines/{id}");
    let invalid =
        |reason: &str| json!({"stage":"pipeline","state":"lookup_failed","reason":reason});
    let sha = row["sha"].as_str().unwrap_or("");
    let status = row["status"].as_str().unwrap_or("");
    if !(row["project_id"] == json!(project.id)
        || row["project_id"] == json!(project.id.to_string()))
        || !matches!(sha.len(), 40 | 64)
        || !sha.bytes().all(|c| c.is_ascii_hexdigit())
        || status.is_empty()
    {
        return Ok(invalid("invalid_pipeline_identity"));
    }
    let mut info = json!({"stage":"pipeline","id":id,"sha":sha,"status":status,"url":format!("{}/{}/-/pipelines/{id}",project.origin,project.path)});
    let (state, reason) = match status {
        "skipped" => ("not_run", "skipped"),
        "created"
        | "waiting_for_resource"
        | "preparing"
        | "pending"
        | "running"
        | "scheduled"
        | "manual" => ("pending", "not_final"),
        "success" | "failed" | "canceled" => {
            info["stage"] = json!("test_report");
            let (report, _) = project
                .get(
                    app,
                    &format!("{tail}/test_report_summary"),
                    &[("per_page", "1".into())],
                )
                .await?;
            let total = &report["total"];
            let suites = report["test_suites"].as_array();
            let broken = |x: &Value| {
                !matches!(&x["suite_error"], Value::Null | Value::Bool(false))
                    && x["suite_error"] != ""
            };
            let mut tests = json!({});
            let mut counts = Vec::new();
            for k in ["count", "success", "failed", "skipped", "error"] {
                if let Some(v) = total[k].as_u64().filter(|n| *n <= 9007199254740991) {
                    tests[k] = json!(v);
                    counts.push(v);
                }
            }
            if broken(total) || broken(&report) || suites.is_some_and(|s| s.iter().any(broken)) {
                ("lookup_failed", "suite_error")
            } else if counts.len() != 5 || counts[0] != counts[1..].iter().sum::<u64>() {
                ("lookup_failed", "invalid_totals")
            } else if counts[0] > 0 {
                info["tests"] = tests;
                ("reported", "test_summary")
            } else if suites.is_some_and(Vec::is_empty) {
                ("report_missing", "no_published_tests")
            } else {
                ("lookup_failed", "empty_or_invalid_suite")
            }
        }
        _ => ("lookup_failed", "unknown_status"),
    };
    info["state"] = json!(state);
    info["reason"] = json!(reason);
    Ok(info)
}
pub async fn inspect(app: &Server, a: &mut Actor, args: &Value) -> Result<Value> {
    let target = args["project"].as_str().ok_or_else(bad)?.trim();
    let ids = issue::numbers(args, "pipelineIds", 5)?;
    let numbers = issue::numbers(args, "issueNumbers", 3)?;
    if ids.is_empty() && numbers.is_empty() {
        return Err(bad());
    }
    if args
        .get("includeAcceptance")
        .is_some_and(|v| !v.is_boolean())
    {
        return Err(bad());
    }
    let enabled = records::projects(a, true).await?;
    let mut matches = enabled.iter().filter(|x| {
        x["path"]
            .as_str()
            .is_some_and(|s| s == target || s.rsplit('/').next() == Some(target))
    });
    let found = matches.next().ok_or(Error(Code::NOT_FOUND))?;
    if matches.next().is_some() {
        return Err(Error(Code::NOT_FOUND));
    }
    let binding = records::id(&found["bindingId"])?;
    let project = resolve(a, binding, true).await?;
    let project_id = project.id.to_string();
    if found["path"] != project.path || found["projectId"] != project_id {
        return Err(Error(Code::NOT_FOUND));
    }
    let mut issues = Vec::new();
    for iid in numbers {
        let mut entry = issue::inspect(&project, app, iid, args["includeAcceptance"] == true)
            .await
            .unwrap_or_else(|_| json!({"ci":issue::failure("merge_request")}));
        entry["iid"] = json!(iid);
        entry["issue"] = json!(format!(
            "{}/{}/-/issues/{iid}",
            project.origin, project.path
        ));
        issues.push(entry);
    }
    let mut pipelines = Vec::new();
    for id in ids {
        let ci = pipeline(&project, app, id)
            .await
            .unwrap_or_else(|_| issue::failure("pipeline"));
        pipelines.push(json!({"pipelineId":id,"ci":ci}));
    }
    if resolve(a, binding, true).await? != project {
        return Err(Error(Code::NOT_FOUND));
    }
    Ok(
        json!({"project":project.path,"issues":issues,"pipelines":pipelines,
        "rule":"Keep MR-reported counts separate from verified CI tests. pipeline_not_found means no visible pipeline for this exact SHA. report_missing means no published test results. Neither proves tests never ran. Never substitute a branch pipeline."}),
    )
}
pub(crate) async fn original(
    app: &Server,
    a: &mut Actor,
    id: Uuid,
    path: &str,
) -> Result<reqwest::Response> {
    let project = resolve(a, id, false).await?;
    sqlx::query("SELECT 1 FROM gitlab_project p JOIN gitlab_connection c ON p.connection_id=c.id WHERE p.id=$1 AND c.account_id=$2 AND (p.space_id=NULLIF($3,0) OR p.space_id IS NULL) AND p.project_id=$4 AND c.sealed_token=$5 AND c.origin=$6 FOR SHARE OF c,p").bind(id).bind(a.uid).bind(a.space).bind(project.id).bind(&project.marker).bind(&project.origin).fetch_one(&mut *a.tx).await?;
    let mut url = reqwest::Url::parse(&format!(
        "{}projects/{}/repository/files/",
        repositories::git_base(&project.origin)?,
        project.id
    ))
    .map_err(|_| bad())?;
    url.path_segments_mut()
        .map_err(|_| bad())?
        .pop_if_empty()
        .push(path)
        .push("raw");
    let mut request = app.http.get(url).query(&[("ref", "HEAD")]);
    if let Some(token) = project.token {
        request = request.header("PRIVATE-TOKEN", token)
    }
    let r = request.send().await?;
    if r.status() != Code::OK {
        return Err(upstream());
    }
    Ok(r)
}
