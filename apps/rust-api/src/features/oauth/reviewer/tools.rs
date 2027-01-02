use super::*;
const SAMPLE: &str = "11111111-1111-4111-8111-111111111111";
const RECIPIENT: &str = "pilot@example.invalid";
const USER: &str = "atlas@example.invalid";
fn allowed(name: &str, scope: &str) -> bool {
    let has = |s| scope.split(' ').any(|v| v == s);
    match name {
        "connection_status" | "list_labels" | "search_passages" | "search_comparison_evidence" => {
            true
        }
        "list_mail_accounts" | "list_mail_folders" | "search_mail" | "read_mail" => {
            has("mail:read")
        }
        "prepare_mail_draft" | "get_mail_draft_status" => has("mail:draft"),
        "list_mybox_folders" | "browse_mybox" | "read_mybox_file" => has("storage:read"),
        "list_gitlab_projects" | "read_gitlab_project" | "inspect_gitlab_ci" => {
            has("repository:read")
        }
        "list_google_svn_bindings"
        | "review_google_svn_changes"
        | "get_google_svn_commit_status" => has("repository:read") && has("storage:read"),
        "prepare_google_svn_commit" | "approve_google_svn_commit" => {
            has("repository:write") && has("storage:read")
        }
        _ => false,
    }
}
fn catalog(scope: &str) -> Value {
    let mut all: Vec<Value> = serde_json::from_str(include_str!("../../../catalog.json")).unwrap();
    for (name, fields) in [
        ("list_labels", &[][..]),
        ("list_mybox_folders", &[][..]),
        ("browse_mybox", &["drive", "root", "folder", "query"][..]),
        (
            "read_mybox_file",
            &["drive", "root", "item", "encoding"][..],
        ),
    ] {
        let mut props = json!({});
        for field in fields {
            props[*field] = json!({"type":"string"});
        }
        all.push(json!({"name":name,"inputSchema":{"type":"object","properties":props}}));
    }
    all.retain_mut(|t|{
        let name=t["name"].as_str().unwrap_or_default();
        if !allowed(name,scope){return false;}
        let read=!matches!(name,"prepare_mail_draft"|"prepare_google_svn_commit");
        let description = match name {
            "list_labels" => "List project labels in the Atlas demo workspace and the sample sources associated with each label. Use this to identify which sources share a project label before comparing documents and email.",
            _ => t["description"].as_str().unwrap_or(name),
        };
        t["description"]=json!(format!("Atlas simulation only. No external changes. {description}"));
        t["annotations"]=json!({"readOnlyHint":read,"destructiveHint":false,"openWorldHint":false,"idempotentHint":read});
        true
    });
    json!({"tools":all})
}
fn prepare(s: &mut Session, kind: &str, preview: String) -> Option<Value> {
    if s.actions.len() >= 20 || preview.len() > 8192 {
        return None;
    }
    let id = Uuid::new_v4().to_string();
    let until = s.until.min(Instant::now() + Duration::from_secs(1800));
    let t = time::OffsetDateTime::now_utc() + until.saturating_duration_since(Instant::now());
    let expires = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        t.year(),
        t.month() as u8,
        t.day(),
        t.hour(),
        t.minute(),
        t.second()
    );
    let action = json!({"id":id,"requestId":id,"kind":kind,"state":"pending","preview":preview,"expiresAt":expires,"approvalUrl":format!("{}{HOME}/approval/{id}",cloud_auth::origin()),"externalChanges":false});
    s.actions.insert(id, (until, action.clone()));
    Some(action)
}
fn call(s: &mut Session, name: &str, a: &Value, scope: &str, shared: &[Value]) -> Option<Value> {
    if !allowed(name, scope) {
        return None;
    }
    s.actions.retain(|_, (until, _)| *until > Instant::now());
    let origin = cloud_auth::origin();
    let plans = || {
        PLANS
            .iter()
            .enumerate()
            .map(|(i, text)| json!({"text":text,"url":format!("{origin}/api/reviewer/atlas/{i}")}))
            .collect::<Vec<_>>()
    };
    let mail = json!({"subject":"Atlas pilot approval","uid":1,"uidValidity":"1","folder":"INBOX","sender":RECIPIENT});
    let inbox = a["connectionId"] == SAMPLE && a["folder"] == "INBOX";
    let in_box = a["drive"] == SAMPLE && a["root"] == "atlas";
    let query = a["query"].as_str().unwrap_or_default().to_lowercase();
    let empty = |k: &str| a[k].is_null() || a[k] == json!([]);
    Some(match name {
        "connection_status" => {
            json!({"team":"Atlas","simulation":true,"scopes":scope.split(' ').collect::<Vec<_>>(),"index":{"state":"ready","documents":2+s.files.len()+shared.len()}})
        }
        "list_labels" => {
            json!([{"name":"Atlas","sources":["Team plans","Sample mailbox","Atlas Demo"]}])
        }
        "search_passages" => {
            let question = a["question"].as_str()?.to_lowercase();
            if question.is_empty() || question.len() > 8000 {
                return None;
            }
            let mut files = plans();
            for (route, list) in [("files", s.files.as_slice()), ("shared", shared)] {
                for f in list {
                    files.push(json!({"name":f["name"],"text":f["text"],"url":format!("{origin}{HOME}/{route}/{}",f["id"].as_str()?)}));
                }
            }
            files.retain(|p| {
                let text = format!(
                    "{} {}",
                    p["name"].as_str().unwrap_or_default(),
                    p["text"].as_str().unwrap_or_default()
                )
                .to_lowercase();
                question
                    .split_whitespace()
                    .any(|w| w.chars().count() >= 2 && text.contains(w))
            });
            json!(files)
        }
        "search_comparison_evidence" => {
            let questions = a["questions"].as_array()?;
            if !(2..=4).contains(&questions.len()) {
                return None;
            }
            if questions.iter().any(|v| {
                v.as_str().is_some_and(|q| {
                    q.to_lowercase().contains("atlas") || q.to_lowercase().contains("pilot")
                })
            }) {
                json!(plans())
            } else {
                json!([])
            }
        }
        "list_mail_accounts" => {
            json!({"connections":[{"id":SAMPLE,"address":USER,"provider":"bizbee","sendEnabled":allowed("prepare_mail_draft",scope),"chatSendEnabled":false}]})
        }
        "list_mail_folders" if a["connectionId"] == SAMPLE => json!(["INBOX"]),
        "search_mail" if inbox => {
            if "atlas pilot approval".contains(&query)
                && (a["sender"].is_null() || a["sender"] == RECIPIENT)
            {
                json!([mail])
            } else {
                json!([])
            }
        }
        "read_mail" if inbox && a["uid"] == 1 && a["uidValidity"] == "1" => {
            let mut m = mail;
            m["body"] = json!("Please approve the three-week Atlas pilot.");
            m
        }
        "prepare_mail_draft"
            if a["connectionId"] == SAMPLE
                && a["mode"] == "new"
                && a["to"] == json!([RECIPIENT])
                && empty("cc")
                && empty("bcc")
                && empty("fileIds")
                && a["source"].is_null()
                && a["replacesExpiredId"].is_null()
                && (a["fromAddress"].is_null() || a["fromAddress"] == USER) =>
        {
            return prepare(
                s,
                "mail",
                format!(
                    "{USER} → {RECIPIENT}\n{}\n{}",
                    a["subject"].as_str().unwrap_or_default(),
                    a["body"].as_str()?
                ),
            );
        }
        "get_mail_draft_status" | "get_google_svn_commit_status" | "approve_google_svn_commit" => {
            let (kind, key) = if name == "get_mail_draft_status" {
                ("mail", "id")
            } else {
                ("svn", "requestId")
            };
            s.actions
                .get(a[key].as_str()?)
                .filter(|(_, v)| v["kind"] == kind)?
                .1
                .clone()
        }
        "list_mybox_folders" => {
            json!({"folders":[{"drive":SAMPLE,"root":"atlas","name":"Atlas Demo","create":false,"readOriginal":true}]})
        }
        "browse_mybox" if in_box && (a["folder"].is_null() || a["folder"] == "atlas") => {
            if "atlas-plan.txt".contains(&query) {
                json!([{"name":"Atlas-plan.txt","item":"plan"}])
            } else {
                json!([])
            }
        }
        "read_mybox_file" if in_box && a["item"] == "plan" => {
            if a["encoding"] == "text" {
                json!(PLANS[1])
            } else {
                json!(base64::engine::general_purpose::STANDARD.encode(PLANS[1]))
            }
        }
        "list_gitlab_projects" => {
            json!({"projects":[{"bindingId":SAMPLE,"project":"atlas/pilot"}]})
        }
        "read_gitlab_project" if a["bindingId"] == SAMPLE => match a["kind"].as_str()? {
            "issues" | "issue" if a["iid"].is_null() || a["iid"] == 1 => {
                json!({"iid":1,"title":"Extend pilot to three weeks"})
            }
            "pipeline" | "pipelines" if a["iid"].is_null() || a["iid"] == 7 => {
                json!({"iid":7,"status":"passed"})
            }
            _ => return None,
        },
        "inspect_gitlab_ci" if a["project"] == "atlas/pilot" => {
            for (k, id, max) in [("issueNumbers", 1, 3), ("pipelineIds", 7, 5)] {
                if !a[k].is_null() {
                    let ids = a[k].as_array()?;
                    if ids.len() > max || ids.iter().any(|i| i != id) {
                        return None;
                    }
                }
            }
            json!({"project":"atlas/pilot","issue":1,"pipeline":7,"status":"passed","tests":3})
        }
        "list_google_svn_bindings" => json!([{"bindingId":SAMPLE,"label":"Atlas"}]),
        "review_google_svn_changes" if a["bindingId"] == SAMPLE => {
            json!([{"fileId":"atlas-plan","name":"Atlas-plan.txt","googleDrive":PLANS[1],"svn":PLANS[0],"revision":12}])
        }
        "prepare_google_svn_commit"
            if a["bindingId"] == SAMPLE && a["fileIds"] == json!(["atlas-plan"]) =>
        {
            return prepare(
                s,
                "svn",
                format!(
                    "Atlas-plan.txt\n{}\n{}\n{}",
                    PLANS[0],
                    PLANS[1],
                    a["message"].as_str()?
                ),
            )
        }
        _ => return None,
    })
}
pub async fn mcp(app: &Server, key: &str, r: Value) -> Result<Response> {
    let token = hash(key);
    let active = |d: &Demo| {
        d.grants
            .get(&token)
            .filter(|g| g.kind == "access" && d.sessions.contains_key(&g.owner))
            .cloned()
            .ok_or_else(unauthorized)
    };
    active(&lock(app))?;
    let name = r["params"]["name"].as_str().unwrap_or("");
    let shared = if matches!(name, "search_passages" | "connection_status") {
        storage::reviewer_library(app).await?
    } else {
        vec![]
    };
    let mut d = lock(app);
    let grant = active(&d)?;
    let scope = grant.auth["scope"].as_str().ok_or_else(denied)?;
    let s = d.sessions.get_mut(&grant.owner).ok_or_else(unauthorized)?;
    let id = &r["id"];
    if r["jsonrpc"] != "2.0" {
        return Err(bad());
    }
    let result = match r["method"].as_str().unwrap_or_default() {
        "initialize" => {
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"cibo-drive-atlas-demo","version":"0.2.8"}})
        }
        "notifications/initialized" => return Ok(Code::ACCEPTED.into_response()),
        "ping" => json!({}),
        "tools/list" => catalog(scope),
        "tools/call" => match call(s, name, &r["params"]["arguments"], scope, &shared) {
            Some(v) => {
                json!({"content":[{"type":"text","text":json!({"demo":true,"result":v}).to_string()}]})
            }
            None => {
                json!({"isError":true,"content":[{"type":"text","text":"Invalid or unavailable Atlas sample. No action taken."}]})
            }
        },
        _ => return Ok(Json(
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
        )
        .into_response()),
    };
    Ok(Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response())
}
