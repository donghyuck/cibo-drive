pub(crate) use super::service::valid_address;
use super::service::{account, chat_enabled, grant, threaded, validate};
// Web and scoped MCP review share one nonce and one delivery state.
use crate::features::mail::repo;
use crate::*;
use std::{collections::HashMap, time::Instant};
use tokio::sync::Mutex;

pub type Store = Mutex<HashMap<Uuid, Draft>>;
#[derive(Clone)]
pub struct Draft {
    owner: Uuid,
    space: i32,
    files: Vec<delivery::File>,
    attachment_version: Option<Uuid>,
    grant: Option<Uuid>,
    connection: Uuid,
    version: Uuid,
    expires: Instant,
    nonce: Uuid,
    edited: bool,
    preview: Value,
    state: &'static str,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct New {
    pub(super) connection_id: Uuid,
    pub(super) mode: String,
    pub(super) source: Option<Value>,
    #[serde(default)]
    pub(super) subject: String,
    pub(super) body: String,
    #[serde(default)]
    pub(super) to: Vec<String>,
    #[serde(default)]
    pub(super) cc: Vec<String>,
    #[serde(default)]
    pub(super) bcc: Vec<String>,
    #[serde(default)]
    pub(super) file_ids: Vec<Uuid>,
    pub(super) from_address: Option<String>,
    pub(super) from_provider: Option<String>,
}
pub async fn prepare(app: &Server, a: &mut Actor, args: &Value, ai: bool) -> Result<Value> {
    let mut input: New = serde_json::from_value(args.clone()).map_err(|_| cloud_auth::bad())?;
    if input.body.trim().is_empty() || input.body.encode_utf16().count() > 8000 {
        return Err(cloud_auth::bad());
    }
    let connection = input.connection_id;
    let (provider, from, version, multiple) = account(a, connection).await?;
    let reply = threaded(a, &mut input, &from, ai).await?;
    validate(&input, if input.mode == "forward" { 48000 } else { 8000 })?;
    let subject = input.subject.trim();
    let body = input.body.trim();
    if (multiple && input.from_address.is_none())
        || input
            .from_address
            .is_some_and(|s| !s.eq_ignore_ascii_case(&from))
        || input.from_provider.is_some_and(|s| s != provider)
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    let owner_grant = if ai { Some(grant(a).await?) } else { None };
    let (files, attachment_version) =
        delivery::files(a, &input.file_ids, connection, owner_grant).await?;
    let (utc, kst): (String, String) = repo::current_time(&mut a.tx).await?;
    let id = Uuid::new_v4();
    let mut preview = json!({"id":id,"state":"pending","approvalUrl":format!("{}/?mailReview={id}",cloud_auth::origin()),
        "expiresAt":utc,"expiresAtKst":kst,"validMinutes":30,"to":input.to,"cc":input.cc,"bcc":input.bcc,
        "subject":subject,"provider":provider,"from":from,"mode":input.mode,"body":body,"files":files.iter().map(|f|f.visible(false)).collect::<Vec<_>>()});
    if let Some(r) = reply {
        preview["inReplyTo"] = json!(r)
    }
    let nonce = Uuid::new_v4();
    if ai
        && a.allows(&["mail:read", "mail:draft", "mail:send"])
        && chat_enabled(a, connection).await?
    {
        preview["chatApprovalId"] = json!(hash(&nonce.to_string()));
    }
    let mut drafts = app.drafts.lock().await;
    let now = Instant::now();
    drafts.retain(|_, d| d.expires > now);
    if drafts.len() >= 100
        || drafts
            .values()
            .filter(|d| d.owner == a.uid && d.state == "pending")
            .count()
            >= 10
    {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    drafts.insert(
        id,
        Draft {
            owner: a.uid,
            space: a.space,
            files,
            attachment_version,
            grant: owner_grant,
            connection,
            version,
            expires: now + Duration::from_secs(1800),
            nonce,
            edited: false,
            preview: preview.clone(),
            state: "pending",
        },
    );
    Ok(preview)
}
async fn find(app: &Server, a: &mut Actor, id: Uuid, ai: bool) -> Result<Draft> {
    let d = app
        .drafts
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or(Error(Code::NOT_FOUND))?;
    if d.owner != a.uid || d.expires <= Instant::now() || (ai && d.grant != Some(grant(a).await?)) {
        return Err(Error(Code::NOT_FOUND));
    }
    let (provider, from, version, _) = account(a, d.connection).await?;
    if !d.files.is_empty() {
        let ids: Vec<_> = d.files.iter().map(|f| f.id).collect();
        let (refs, version) = delivery::files(a, &ids, d.connection, d.grant).await?;
        if d.space != a.space || refs != d.files || version != d.attachment_version {
            return Err(Error(Code::CONFLICT));
        }
    }
    if version != d.version || d.preview["from"] != from || d.preview["provider"] != provider {
        return Err(Error(Code::CONFLICT));
    }
    Ok(d)
}
pub async fn status(app: &Server, a: &mut Actor, id: Uuid) -> Result<Value> {
    let d = find(app, a, id, true).await?;
    Ok(
        json!({"id":id,"state":d.state,"expiresAt":d.preview["expiresAt"],
      "expiresAtKst":d.preview["expiresAtKst"],"validMinutes":30,"edited":d.edited}),
    )
}
async fn create(
    State(app): State<App>,
    h: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    Ok((
        Code::CREATED,
        Json(prepare(&app, &mut a, &input, false).await?),
    )
        .into_response())
}
async fn review(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let d = find(&app, &mut a, id, false).await?;
    Ok(details(id, d))
}
fn details(id: Uuid, d: Draft) -> Json<Value> {
    if d.state != "pending" {
        return Json(json!({"id":id,"state":d.state}));
    }
    let p = d.preview;
    Json(
        json!({"id":id,"state":"pending","mode":p["mode"],"nonce":d.nonce,"provider":p["provider"],"edited":d.edited,
      "expiresAt":p["expiresAt"],"files":d.files.iter().map(|f|f.visible(true)).collect::<Vec<_>>(),"mail":{"from":p["from"],"to":p["to"],"cc":p["cc"],"bcc":p["bcc"],"subject":p["subject"],"text":p["body"]}}),
    )
}
async fn reject(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let draft = find(&app, &mut a, id, false).await?;
    if args["action"] == "send" && args["confirm"] == true && args["nonce"] == json!(draft.nonce) {
        return Ok(Json(dispatch(&app, &mut a, id, draft, false).await?));
    }
    if args["action"] != "reject" || args["nonce"] != json!(draft.nonce) {
        return Err(Error(Code::FORBIDDEN));
    }
    let mut drafts = app.drafts.lock().await;
    let current = drafts.get_mut(&id).ok_or(Error(Code::NOT_FOUND))?;
    if current.expires <= Instant::now() {
        return Err(Error(Code::NOT_FOUND));
    }
    if current.state != "pending" || current.nonce != draft.nonce {
        return Err(Error(Code::CONFLICT));
    }
    current.state = "rejected";
    Ok(Json(json!({"id":id,"state":"rejected"})))
}
pub fn routes() -> Router<App> {
    Router::new().route("/api/mail-drafts", post(create)).route(
        "/api/mail-drafts/{id}",
        get(review).post(reject).patch(edit),
    )
}

pub async fn send(app: &Server, a: &mut Actor, args: &Value) -> Result<Value> {
    let id = records::id(&args["id"])?;
    let d = find(app, a, id, true).await?;
    if !d.preview["chatApprovalId"].is_string()
        || d.preview["chatApprovalId"] != args["chatApprovalId"]
        || !chat_enabled(a, d.connection).await?
    {
        return Err(Error(Code::FORBIDDEN));
    }
    dispatch(app, a, id, d, true).await
}

async fn dispatch(app: &Server, a: &mut Actor, id: Uuid, d: Draft, chat: bool) -> Result<Value> {
    static SENDING: Semaphore = Semaphore::const_new(1);
    let _permit = SENDING.try_acquire().map_err(|_| Error(Code::CONFLICT))?;
    if d.state != "pending" {
        return Ok(json!({"id":id,"state":d.state,"rejected":[]}));
    }
    let files = delivery::contents(app, &d.files).await?;
    let checked = find(app, a, id, chat).await?;
    if checked.nonce != d.nonce || (chat && !chat_enabled(a, d.connection).await?) {
        return Err(Error(Code::CONFLICT));
    }
    let mail = &d.preview;
    let transport = delivery::transport(a, d.connection, mail, d.version).await?;
    let receipt = |state: &str| json!({"id":id,"state":state,"rejected":[]});
    {
        let mut drafts = app.drafts.lock().await;
        let entry = drafts.get_mut(&id).ok_or(Error(Code::NOT_FOUND))?;
        if entry.expires <= Instant::now() {
            return Err(Error(Code::NOT_FOUND));
        }
        if entry.nonce != d.nonce || (chat && entry.edited) {
            return Err(Error(Code::CONFLICT));
        }
        if entry.state != "pending" {
            return Ok(receipt(entry.state));
        }
        entry.state = "sending";
    }
    let state = match transport.deliver(app, id, mail, files).await {
        Ok(true) => "accepted",
        Ok(false) => "unknown",
        Err(_) => "failed",
    };
    if let Some(entry) = app.drafts.lock().await.get_mut(&id) {
        entry.state = state;
    }
    Ok(receipt(state))
}

async fn edit(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(mut v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let d = find(&app, &mut a, id, false).await?;
    if v.as_object().is_none_or(|obj| {
        obj.len() != 7
            || !["nonce", "to", "cc", "bcc", "subject", "body", "fileIds"]
                .iter()
                .all(|k| obj.contains_key(*k))
    }) {
        return Err(Error(Code::BAD_REQUEST));
    }
    let nonce = records::id(&v["nonce"])?;
    v.as_object_mut().unwrap().remove("nonce");
    v["connectionId"] = json!(d.connection);
    v["mode"] = json!("new");
    let input: New = serde_json::from_value(v).map_err(|_| Error(Code::BAD_REQUEST))?;
    validate(&input, 48000)?;
    if !input.file_ids.is_empty() && d.space != a.space {
        return Err(Error(Code::CONFLICT));
    }
    let (files, attachment_version) =
        delivery::files(&mut a, &input.file_ids, d.connection, d.grant).await?;
    let mut drafts = app.drafts.lock().await;
    let current = drafts.get_mut(&id).ok_or(Error(Code::NOT_FOUND))?;
    if current.nonce != nonce || current.state != "pending" || current.expires <= Instant::now() {
        return Err(Error(Code::CONFLICT));
    }
    current.nonce = Uuid::new_v4();
    current.edited = true;
    current.files = files;
    current.attachment_version = attachment_version;
    let p = &mut current.preview;
    p.as_object_mut().unwrap().remove("chatApprovalId");
    p["subject"] = json!(input.subject.trim());
    p["body"] = json!(input.body.trim());
    p["to"] = json!(input.to);
    p["cc"] = json!(input.cc);
    p["bcc"] = json!(input.bcc);
    let updated = current.clone();
    Ok(details(id, updated))
}
