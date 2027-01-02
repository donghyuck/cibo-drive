// Web and scoped MCP review share one nonce and one delivery state.
use crate::*;
use std::{
    collections::{HashMap, HashSet},
    time::Instant,
};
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
struct New {
    connection_id: Uuid,
    mode: String,
    source: Option<Value>,
    #[serde(default)]
    subject: String,
    body: String,
    #[serde(default)]
    to: Vec<String>,
    #[serde(default)]
    cc: Vec<String>,
    #[serde(default)]
    bcc: Vec<String>,
    #[serde(default)]
    file_ids: Vec<Uuid>,
    from_address: Option<String>,
    from_provider: Option<String>,
}
pub(crate) fn valid_address(s: &str) -> bool {
    let Some((name, domain)) = s.split_once('@') else {
        return false;
    };
    s.len() <= 254
        && !name.is_empty()
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
        && domain.contains('.')
        && domain.split('.').all(|p| {
            !p.is_empty()
                && !p.starts_with('-')
                && !p.ends_with('-')
                && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}
async fn grant(a: &mut Actor) -> Result<Uuid> {
    Ok(sqlx::query_scalar("SELECT tkn_idntfr FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0) AND expry_dt>now() AND pkce_challenge IS NULL")
        .bind(&a.digest).bind(a.uid).bind(a.space).fetch_one(&mut *a.tx).await?)
}
async fn account(a: &mut Actor, id: Uuid) -> Result<(String, String, Uuid, bool)> {
    sqlx::query_as("SELECT p.provider,p.address,p.send_version,EXISTS(SELECT FROM personal_mail_connection o WHERE o.account_id=p.account_id AND o.id<>p.id AND o.provider=p.provider AND o.mcp_enabled)
     FROM personal_mail_connection p WHERE p.account_id=$1 AND p.id=$2 AND p.mcp_enabled AND p.send_enabled")
       .bind(a.uid).bind(id).fetch_optional(&mut *a.tx).await?.ok_or(Error(Code::FORBIDDEN))
}
async fn threaded(a: &mut Actor, input: &mut New, from: &str, ai: bool) -> Result<Option<String>> {
    let bad = cloud_auth::bad;
    if input.mode == "new" {
        if input.source.is_some() {
            return Err(bad());
        }
        return Ok(None);
    }
    let reply = matches!(input.mode.as_str(), "reply" | "replyAll");
    if (!reply && input.mode != "forward")
        || (reply && (!input.to.is_empty() || !input.cc.is_empty() || !input.bcc.is_empty()))
        || (!reply && input.to.is_empty())
    {
        return Err(bad());
    }
    if ai && !a.allows(&["mail:read"]) {
        return Err(cloud_auth::denied());
    }
    let mut source = input.source.take().ok_or_else(bad)?;
    if !source.as_object().is_some_and(|s| {
        s.keys()
            .all(|k| matches!(k.as_str(), "folder" | "uid" | "uidValidity" | "messageRef"))
    }) {
        return Err(bad());
    }
    source["connectionId"] = json!(input.connection_id);
    let original = mailbox::call(a, &source, "read_mail", ai).await?;
    let subject = original["subject"].as_str().ok_or_else(bad)?;
    if input.subject.is_empty() {
        let clean = subject.replace(|c: char| c.is_ascii_control(), " ");
        let base = clean
            .split_once(':')
            .filter(|(prefix, _)| {
                matches!(prefix.to_ascii_lowercase().as_str(), "re" | "fw" | "fwd")
            })
            .map(|(_, s)| s.trim_start())
            .unwrap_or(&clean);
        input.subject = format!("{}: {base}", if reply { "Re" } else { "Fwd" });
    }
    if reply {
        let mut seen = HashSet::from([from.to_ascii_lowercase()]);
        let mut add = |field: &str, out: &mut Vec<String>| -> Result<()> {
            for v in original[field].as_array().ok_or_else(bad)? {
                let address = v.as_str().filter(|s| valid_address(s)).ok_or_else(bad)?;
                if seen.insert(address.to_ascii_lowercase()) {
                    out.push(address.into())
                }
            }
            Ok(())
        };
        add(
            if original["replyTo"] == json!([]) {
                "from"
            } else {
                "replyTo"
            },
            &mut input.to,
        )?;
        if input.mode == "replyAll" {
            add("to", &mut input.cc)?;
            add("cc", &mut input.cc)?;
        }
        if input.to.is_empty() && !input.cc.is_empty() {
            input.to.push(input.cc.remove(0))
        }
        return Ok(original["messageId"]
            .as_str()
            .filter(|s| {
                s.len() <= 502
                    && s.starts_with('<')
                    && s.ends_with('>')
                    && s.len() > 2
                    && !s[1..s.len() - 1].contains(['<', '>'])
                    && !s.chars().any(|c| c.is_control() || c.is_whitespace())
            })
            .map(str::to_owned));
    }
    if original["truncated"] != false {
        return Err(Error(Code::CONFLICT));
    }
    let senders = original["from"]
        .as_array()
        .ok_or_else(bad)?
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    let date = original["date"].as_str().unwrap_or("");
    let text = original["text"].as_str().ok_or_else(bad)?;
    input.body.push_str(&format!(
        "\n\n---- 전달된 메일 ----\n보낸 사람: {senders}\n날짜: {date}\n제목: {subject}\n\n{text}"
    ));
    Ok(None)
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
    let (utc,kst):(String,String)=sqlx::query_as("SELECT to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),to_char(t AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD HH24:MI:SS')||' KST' FROM (SELECT clock_timestamp()+interval '30 min' t) d").fetch_one(&mut *a.tx).await?;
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

async fn chat_enabled(a: &mut Actor, connection: Uuid) -> Result<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT FROM personal_mail_connection p JOIN mcp_acs_tkn t ON t.tkn_idntfr=p.chat_send_token_id
       WHERE p.id=$1 AND p.account_id=$2 AND p.send_enabled AND p.mcp_enabled AND t.acnt_idntfr=$2 AND t.doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0)
       AND t.tkn_sha256=$4 AND t.oauth_clnt_id IN ('cibo-chatgpt','cibo-codex') AND t.oauth_rsrc_url=$5
       AND (t.service_scopes IS NULL OR 'mail:send'=ANY(t.service_scopes)) AND t.expry_dt>now() AND t.pkce_challenge IS NULL)")
      .bind(connection).bind(a.uid).bind(a.space).bind(&a.digest).bind(format!("{}/api/mcp",cloud_auth::origin())).fetch_one(&mut *a.tx).await?)
}
// Never retry uncertain delivery after a disconnect.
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

fn validate(input: &New, limit: usize) -> Result<()> {
    let subject = input.subject.trim();
    let body = input.body.trim();
    let mut seen = HashSet::new();
    if input.file_ids.len() > 10
        || input.to.is_empty()
        || body.is_empty()
        || body.contains('\0')
        || body.encode_utf16().count() > limit
        || subject.is_empty()
        || subject.encode_utf16().count() > 500
        || subject.chars().any(|c| c.is_ascii_control())
        || input.to.len() + input.cc.len() + input.bcc.len() > 30
        || input
            .to
            .iter()
            .chain(&input.cc)
            .chain(&input.bcc)
            .any(|s| !valid_address(s) || !seen.insert(s.to_ascii_lowercase()))
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    Ok(())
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
