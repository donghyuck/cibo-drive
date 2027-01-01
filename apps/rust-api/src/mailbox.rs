// Read-only IMAP. Live credentials are restricted to the provider TLS endpoints.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use mail_parser::{MessageParser, MimeHeaders};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    net::TcpStream,
};

fn bad() -> Error {
    Error(Code::BAD_REQUEST)
}
fn invalid() -> Error {
    Error(Code::BAD_GATEWAY)
}
fn unsupported() -> Error {
    Error(Code::UNSUPPORTED_MEDIA_TYPE)
}
fn quote(v: &str) -> Result<String> {
    if v.chars().any(char::is_control) || v.encode_utf16().count() > 500 {
        return Err(bad());
    }
    Ok(format!(
        "\"{}\"",
        v.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    connection_id: Uuid,
    folder: Option<String>,
    query: Option<String>,
    sender: Option<String>,
    since: Option<String>,
    unread_only: Option<bool>,
    limit: Option<usize>,
    uid: Option<u32>,
    uid_validity: Option<String>,
    message_ref: Option<String>,
    attachment_id: Option<String>,
    start: Option<usize>,
}

trait Stream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin> Stream for T {}
struct Imap(BufReader<Box<dyn Stream>>);
impl Imap {
    async fn line(&mut self) -> Result<String> {
        let mut line = String::new();
        (&mut self.0).take(65536).read_line(&mut line).await?;
        if !line.ends_with("\r\n") {
            return Err(invalid());
        }
        line.truncate(line.len() - 2);
        Ok(line)
    }
    async fn command(&mut self, cmd: &str, max: usize) -> Result<(Vec<String>, Vec<u8>)> {
        self.0
            .get_mut()
            .write_all(format!("C1 {cmd}\r\n").as_bytes())
            .await?;
        let mut lines = Vec::new();
        let mut data = Vec::new();
        let mut budget = 512 * 1024usize;
        loop {
            let line = self.line().await?;
            budget = budget.checked_sub(line.len() + 2).ok_or_else(invalid)?;
            if line.starts_with("C1 OK") {
                return Ok((lines, data));
            }
            if line.starts_with("C1 ") || line.starts_with("* BYE") {
                return Err(invalid());
            }
            if let Some((_, literal)) = line.strip_suffix('}').and_then(|v| v.rsplit_once('{')) {
                let len = literal.parse::<usize>().map_err(|_| invalid())?;
                if len > max || !data.is_empty() {
                    return Err(Error(Code::PAYLOAD_TOO_LARGE));
                }
                data.resize(len, 0);
                self.0.read_exact(&mut data).await?;
            }
            lines.push(line);
        }
    }
    async fn fetch(&mut self, uid: u32, headers: bool) -> Result<String> {
        let section = if headers { "HEADER" } else { "" };
        let (lines, data) = self
            .command(
                &format!("UID FETCH {uid} (UID BODY.PEEK[{section}])"),
                if headers { 65536 } else { 5 * 1024 * 1024 },
            )
            .await?;
        if data.is_empty()
            || !lines
                .iter()
                .any(|s| s.contains(&format!("(UID {uid} BODY[")))
        {
            return Err(Error(Code::NOT_FOUND));
        }
        String::from_utf8(data).map_err(|_| unsupported())
    }
}
fn header_field<'a>(raw: &'a str, name: &str) -> Option<&'a str> {
    raw.lines()
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
}
fn addresses(raw: &str, k: &str) -> Vec<String> {
    header_field(raw, k)
        .unwrap_or("")
        .split(',')
        .map(|x| {
            x.trim()
                .rsplit('<')
                .next()
                .unwrap_or("")
                .trim_end_matches('>')
        })
        .filter(|v| v.contains('@'))
        .map(str::to_string)
        .collect()
}
fn envelope(raw: &str, uid: u32) -> Result<(Value, Option<String>)> {
    let parsed = MessageParser::default()
        .parse(raw.as_bytes())
        .ok_or_else(unsupported)?;
    let subject = parsed.subject().unwrap_or("");
    let from = addresses(raw, "from");
    let to = addresses(raw, "to");
    let date = if let Some(d) = parsed.date() {
        let t = time::OffsetDateTime::from_unix_timestamp(d.to_timestamp())
            .map_err(|_| unsupported())?;
        Some(format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
            t.year(),
            t.month() as u8,
            t.day(),
            t.hour(),
            t.minute(),
            t.second()
        ))
    } else {
        None
    };
    let id = header_field(raw, "message-id");
    let names = |items: &[String]| {
        items
            .iter()
            .map(|v| json!({"address":v}))
            .collect::<Vec<_>>()
    };
    let reference =
        id.map(|_| hash(&json!([id, date, subject, names(&from), names(&to)]).to_string()));
    let out = json!({"uid":uid,"subject":subject.chars().take(500).collect::<String>(),"from":from.iter().take(5).collect::<Vec<_>>(),"date":date});
    Ok((out, reference))
}
fn extract(
    raw: &str,
    info: &mut Value,
    q: &Input,
    reference: Option<String>,
    uid: u32,
    folder: &str,
    attachment: bool,
) -> Result<Option<Value>> {
    let msg = MessageParser::default()
        .parse(raw.as_bytes())
        .ok_or_else(unsupported)?;
    if msg.attachments().count() > 50 {
        return Err(unsupported());
    }
    let text = msg
        .body_text(0)
        .map(|v| v.trim_end_matches(['\r', '\n']).to_owned());
    let mut files = Vec::new();
    let mut names = Vec::new();
    let mut selected = None;
    for part in msg.attachments() {
        let name = part.attachment_name().unwrap_or("attachment");
        let kind = part
            .content_type()
            .map(|c| {
                format!("{}/{}", c.ctype(), c.subtype().unwrap_or("octet-stream")).to_lowercase()
            })
            .unwrap_or_else(|| "application/octet-stream".into());
        let bytes = part.contents();
        let internal = hash(
            &json!([
                reference,
                raw.len(),
                files.len(),
                null,
                name,
                kind,
                bytes.len(),
                null
            ])
            .to_string(),
        );
        let id = hash(&json!([q.connection_id, folder, q.uid_validity, uid, internal]).to_string());
        let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
        let image = matches!(ext.as_str(), "png" | "jpg" | "jpeg");
        let mut file = json!({"attachmentId":id,"name":name,"type":kind,"kind":if image{"image"}else if matches!(ext.as_str(),"txt"|"csv"|"md"){"text"}else{"unsupported"}});
        if attachment && q.attachment_id.as_deref() == Some(id.as_str()) {
            file["uid"] = json!(uid);
            file["folder"] = json!(folder);
            file["bytes"] = json!(bytes.len());
            let start = q.start.unwrap_or(0);
            if image {
                let png = ext == "png";
                if start != 0
                    || bytes.len() > 3 * 1024 * 1024
                    || !(if png {
                        bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                    } else {
                        bytes.starts_with(b"\xff\xd8\xff")
                    })
                {
                    return Err(unsupported());
                }
                file["image"] = json!({"type":"image","mimeType":if png{"image/png"}else{"image/jpeg"},"data":STANDARD.encode(bytes)});
            } else if file["kind"] == "text" {
                let data = std::str::from_utf8(&bytes).map_err(|_| unsupported())?;
                if start != 0 || data.encode_utf16().count() > 24000 || data.lines().count() != 1 {
                    return Err(unsupported());
                }
                file["sections"] = json!([{"unit":"line","start":1,"end":1,"text":data.trim()}]);
                file["nextStart"] = Value::Null;
            } else {
                return Err(unsupported());
            }
            selected = Some(file);
        } else {
            names.push(name);
            files.push(file);
        }
    }
    if attachment {
        return selected.map(Some).ok_or(Error(Code::CONFLICT));
    }
    let body = text.unwrap_or_default();
    info["text"] = json!(String::from_utf16_lossy(
        &body.encode_utf16().take(30000).collect::<Vec<_>>()
    ));
    info["truncated"] = json!(body.encode_utf16().count() > 30000);
    info["attachments"] = json!(names);
    info["attachmentFiles"] = json!(files);
    Ok(None)
}

async fn perform(mut imap: Imap, q: &Input, op: &str) -> Result<Value> {
    if op == "list_mail_folders" {
        let (rows, _) = imap.command("LIST \"\" \"*\"", 0).await?;
        let folders: Vec<_> = rows
            .iter()
            .filter(|v| v.starts_with("* LIST ") && !v.to_lowercase().contains("\\noselect"))
            .filter_map(|v| {
                v.split_once(") ")
                    .and_then(|(_, s)| s.split_once(' '))
                    .map(|(_, p)| p.trim_matches('"'))
            })
            .collect();
        return Ok(json!({"folders":folders}));
    }
    let folder = q.folder.as_deref().unwrap_or("INBOX");
    if folder.is_empty() {
        return Err(bad());
    }
    let (lines, _) = imap
        .command(&format!("EXAMINE {}", quote(folder)?), 0)
        .await?;
    let epoch = lines
        .iter()
        .find_map(|l| {
            l.split_once("[UIDVALIDITY ")
                .and_then(|(_, t)| t.split_once(']'))
                .map(|(s, _)| s)
        })
        .filter(|s| s.parse::<u32>().is_ok())
        .ok_or_else(invalid)?;
    let mut result = json!({"connectionId":q.connection_id,"folder":folder,"uidValidity":epoch});
    if op == "search_mail" {
        let limit = q.limit.unwrap_or(20);
        if !(1..=50).contains(&limit) {
            return Err(bad());
        }
        let mut fields = Vec::new();
        for (key, val) in [("TEXT", &q.query), ("FROM", &q.sender)] {
            if let Some(term) = val.as_ref().filter(|s| !s.trim().is_empty()) {
                fields.push(format!("{key} {}", quote(term.trim())?));
            }
        }
        if let Some(date) = &q.since {
            let parts: Vec<_> = date
                .split('-')
                .map(|v| v.parse::<usize>().unwrap_or(0))
                .collect();
            if parts.len() != 3
                || !(1..=12).contains(&parts[1])
                || !(1..=31).contains(&parts[2])
                || !(1..=9999).contains(&parts[0])
            {
                return Err(bad());
            }
            let month = [
                "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
            ][parts[1] - 1];
            fields.push(format!("SINCE {}-{month}-{:04}", parts[2], parts[0]));
        }
        if q.unread_only == Some(true) {
            fields.push("UNSEEN".into());
        }
        if fields.is_empty() {
            fields.push("ALL".into());
        }
        let (rows, _) = imap
            .command(&format!("UID SEARCH {}", fields.join(" ")), 0)
            .await?;
        let mut ids = rows
            .iter()
            .find_map(|v| v.strip_prefix("* SEARCH"))
            .ok_or_else(invalid)?
            .split_whitespace()
            .map(|s| s.parse::<u32>().map_err(|_| invalid()))
            .collect::<Result<Vec<_>>>()?;
        ids.sort_unstable_by(|a, b| b.cmp(a));
        ids.dedup();
        result["totalMatches"] = json!(ids.len());
        let mut messages = Vec::new();
        for uid in ids.into_iter().take(limit) {
            let raw = imap.fetch(uid, true).await?;
            let (mut msg, reference) = envelope(&raw, uid)?;
            if epoch == "0" && reference.is_some() {
                msg["messageRef"] = json!(reference);
            }
            messages.push(msg);
        }
        result["messages"] = json!(messages);
        return Ok(result);
    }
    let uid = q.uid.filter(|u| *u > 0).ok_or_else(bad)?;
    if q.uid_validity.as_deref() != Some(epoch) {
        return Err(Error(Code::CONFLICT));
    }
    let raw = imap.fetch(uid, false).await?;
    let (mut info, reference) = envelope(&raw, uid)?;
    if epoch == "0" && (reference.is_none() || q.message_ref != reference) {
        return Err(Error(Code::CONFLICT));
    }
    let attachment = op == "read_mail_attachment";
    let selected = extract(&raw, &mut info, q, reference, uid, folder, attachment)?;
    if (attachment || epoch == "0") && imap.fetch(uid, false).await? != raw {
        return Err(Error(Code::CONFLICT));
    }
    if let Some(file) = selected {
        return Ok(file);
    }
    info["to"] = json!(addresses(&raw, "to"));
    info["cc"] = json!(addresses(&raw, "cc"));
    info["replyTo"] = json!(addresses(&raw, "reply-to"));
    if let Some(id) = header_field(&raw, "message-id") {
        info["messageId"] = json!(id);
    }
    result
        .as_object_mut()
        .unwrap()
        .extend(info.as_object().unwrap().clone());
    Ok(result)
}

async fn grant(a: &mut Actor, id: Uuid, ai: bool, attachment: bool) -> Result<String> {
    sqlx::query_scalar("SELECT p.xmin::text FROM personal_mail_connection p JOIN user_acnt u ON u.acnt_idntfr=p.account_id
      WHERE p.id=$1 AND p.account_id=$2 AND u.acnt_stts_cd='active'
      AND (NOT $3 OR p.attachment_enabled) AND (NOT $4 OR (p.mcp_enabled AND EXISTS (
       SELECT FROM mcp_acs_tkn t LEFT JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.acnt_idntfr=$2
       AND (t.service_scopes IS NULL OR 'mail:read'=ANY(t.service_scopes))
       AND t.tkn_sha256=$5 AND ((t.doc_space_idntfr=$6 AND m.acnt_idntfr IS NOT NULL AND $6<>0) OR ($6=0 AND t.personal_mail_yn AND (p.provider='bizbee' OR (t.personal_naver_yn AND t.doc_space_idntfr IS NULL AND p.provider='naver')))) AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))")
        .bind(id).bind(a.uid).bind(attachment).bind(ai).bind(&a.digest).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or(Error(Code::NOT_FOUND))
}
pub async fn call(a: &mut Actor, args: &Value, op: &str, ai: bool) -> Result<Value> {
    run_call(a, args, op, ai, None).await
}

pub(crate) async fn replies(
    a: &mut Actor,
    id: &Value,
    requests: &[Value],
    week: &Value,
) -> Result<Value> {
    run_call(
        a,
        &json!({"connectionId":id}),
        "sent_headers",
        true,
        Some((requests, week)),
    )
    .await
}
async fn run_call(
    a: &mut Actor,
    args: &Value,
    op: &str,
    ai: bool,
    sent: Option<(&[Value], &Value)>,
) -> Result<Value> {
    let q: Input = serde_json::from_value(args.clone()).map_err(|_| bad())?;
    let attachment = op == "read_mail_attachment";
    let marker = grant(a, q.connection_id, ai, attachment).await?;
    let (provider,address,sealed):(String,String,String)=sqlx::query_as("SELECT provider,address,sealed_password FROM personal_mail_connection WHERE id=$1 AND account_id=$2").bind(q.connection_id).bind(a.uid).fetch_one(&mut *a.tx).await?;
    let data = timeout(Duration::from_secs(20), async {
        let imap = if address == "reader@example.invalid" && isolated() {
            let port = fixture_port("CIBO_IMAP_PORT")?;
            let mut imap = Imap(BufReader::new(Box::new(
                TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?,
            )));
            if !imap.line().await?.starts_with("* PREAUTH ") {
                return Err(invalid());
            }
            imap
        } else {
            let password = cloud_auth::open(
                &context(a.uid, q.connection_id, &provider, &address),
                &sealed,
            )?;
            connect(&provider, &address, &password).await?
        };
        if let Some((requests, week)) = sent {
            return sent_headers(imap, &address, requests, week).await;
        }
        perform(imap, &q, op).await
    })
    .await
    .map_err(|_| Error(Code::GATEWAY_TIMEOUT))??;
    if grant(a, q.connection_id, ai, attachment).await? != marker {
        return Err(Error(Code::NOT_FOUND));
    }
    Ok(data)
}
pub fn routes() -> Router<App> {
    let mut router = Router::new();
    for (path, op) in [
        ("folders", "list_mail_folders"),
        ("search", "search_mail"),
        ("read", "read_mail"),
    ] {
        router = router.route(
            &format!("/api/personal-mail/{path}"),
            post(
                move |State(app): State<App>, h: HeaderMap, Json(args): Json<Value>| async move {
                    let mut a = actor(&app, &h, false).await?;
                    Ok::<_, Error>(Json(call(&mut a, &args, op, false).await?))
                },
            ),
        );
    }
    router
}

pub(super) fn context(uid: Uuid, id: Uuid, provider: &str, address: &str) -> String {
    json!(["personal-mail", uid, id, provider, address]).to_string()
}
fn isolated() -> bool {
    env::var("CIBO_FIXTURE").as_deref() == Ok("isolated")
        && env::var("CIBO_STORAGE_MASTER_KEY").ok() == Some("63".repeat(32))
}
fn fixture_port(key: &str) -> Result<u16> {
    env::var(key)
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|v| *v > 0)
        .ok_or(Error(Code::SERVICE_UNAVAILABLE))
}
async fn connect(provider: &str, address: &str, password: &str) -> Result<Imap> {
    use tokio_rustls::{
        rustls::{
            pki_types::{CertificateDer, ServerName},
            ClientConfig, RootCertStore,
        },
        TlsConnector,
    };
    let host = match provider {
        "naver" => "imap.naver.com",
        "bizbee" => "api.mail.bizbee.co.kr",
        _ => return Err(bad()),
    };
    let mut roots = RootCertStore::empty();
    let tcp = if address == "tls@example.invalid" && isolated() {
        let der = STANDARD
            .decode(env::var("CIBO_IMAP_TEST_CERT").map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
        roots
            .add(CertificateDer::from(der))
            .map_err(|_| invalid())?;
        TcpStream::connect((
            std::net::Ipv4Addr::LOCALHOST,
            fixture_port("CIBO_IMAP_TLS_PORT")?,
        ))
        .await
    } else {
        if address.ends_with(".invalid") || env::var_os("CIBO_FIXTURE").is_some() {
            return Err(Error(Code::SERVICE_UNAVAILABLE));
        }
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        TcpStream::connect((host, 993)).await
    }
    .map_err(|_| invalid())?;
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| invalid())?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let tls = TlsConnector::from(Arc::new(config))
        .connect(ServerName::try_from(host).map_err(|_| invalid())?, tcp)
        .await
        .map_err(|_| invalid())?;
    let mut client = Imap(BufReader::new(Box::new(tls)));
    let greeting = client.line().await?;
    if !greeting.starts_with("* OK ") || greeting.to_ascii_uppercase().contains("LOGINDISABLED") {
        return Err(invalid());
    }
    client
        .command(
            &format!("LOGIN {} {}", quote(address)?, quote(password)?),
            0,
        )
        .await?;
    Ok(client)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    provider: String,
    address: String,
    password: String,
}
pub(super) async fn register(
    State(app): State<App>,
    h: HeaderMap,
    Json(raw): Json<Value>,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    if !web::configured() {
        return Err(Error(Code::SERVICE_UNAVAILABLE));
    }
    let Registration {
        provider,
        address,
        password,
    } = serde_json::from_value(raw).map_err(|_| bad())?;
    let address = address.to_ascii_lowercase();
    if !draft::valid_address(&address)
        || provider == "naver" && !address.ends_with("@naver.com")
        || password.is_empty()
        || password.chars().any(char::is_control)
        || password.encode_utf16().count() > 256
    {
        return Err(bad());
    }
    let id = Uuid::new_v4();
    let sealed = cloud_auth::seal(&context(a.uid, id, &provider, &address), &password)?;
    drop(
        timeout(
            Duration::from_secs(20),
            connect(&provider, &address, &password),
        )
        .await
        .map_err(|_| Error(Code::GATEWAY_TIMEOUT))??,
    );
    let row:Value=sqlx::query_scalar("INSERT INTO personal_mail_connection(id,account_id,provider,address,sealed_password) VALUES($1,$2,$3,$4,$5)
        RETURNING jsonb_build_object('id',id,'provider',provider,'address',address,'mcpEnabled',mcp_enabled,'attachmentEnabled',attachment_enabled,
        'sendEnabled',send_enabled,'chatSendEnabled',chat_send_token_id IS NOT NULL,'chatSendTokenId',chat_send_token_id,'driveAttachmentEnabled',drive_attachment_enabled)")
        .bind(id).bind(a.uid).bind(provider).bind(address).bind(sealed).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok((Code::CREATED, Json(row)).into_response())
}

fn direct_match(
    raw: &str,
    id: &str,
    account: &str,
    req: &Value,
    week: &Value,
    uid: u32,
) -> Option<String> {
    if header_field(raw, "in-reply-to")? != id
        || !addresses(raw, "from")
            .iter()
            .any(|x| x.eq_ignore_ascii_case(account))
    {
        return None;
    }
    let recipients = req["recipients"].as_array()?;
    if !addresses(raw, "to").iter().any(|email| {
        recipients
            .iter()
            .any(|x| x.as_str().is_some_and(|s| s.eq_ignore_ascii_case(email)))
    }) {
        return None;
    }
    let (info, _) = envelope(raw, uid).ok()?;
    let date = info["date"].as_str()?;
    (date >= req["date"].as_str()? && weekly::within(week, &info["date"])).then(|| date.to_owned())
}

// Only inspect headers in a uniquely identifiable Sent folder. Never use the
// subject as proof of a reply, or return Message-IDs or addresses to the caller.
async fn sent_headers(
    mut imap: Imap,
    account: &str,
    requests: &[Value],
    week: &Value,
) -> Result<Value> {
    let (rows, _) = imap.command("LIST \"\" \"*\"", 0).await?;
    let folders: Vec<_> = rows
        .iter()
        .filter_map(|l| {
            let (flags, rest) = l.strip_prefix("* LIST (")?.split_once(") ")?;
            let name = rest.split_once(' ')?.1.trim_matches('"');
            if flags.to_lowercase().contains("\\noselect") {
                return None;
            }
            (flags
                .split_whitespace()
                .any(|s| s.eq_ignore_ascii_case("\\Sent"))
                || matches!(
                    name.to_lowercase().as_str(),
                    "sent" | "sent messages" | "sent items" | "보낸편지함" | "보낸메일함"
                ))
            .then_some(name)
        })
        .collect();
    let [folder] = folders.as_slice() else {
        return Err(invalid());
    };
    let (selected, _) = imap
        .command(&format!("EXAMINE {}", quote(folder)?), 0)
        .await?;
    let epoch = selected
        .iter()
        .find_map(|l| {
            l.split_once("[UIDVALIDITY ")?
                .1
                .split_once(']')?
                .0
                .parse::<u32>()
                .ok()
        })
        .filter(|n| *n > 0)
        .ok_or_else(invalid)?;
    let mut out = Vec::new();
    for req in requests {
        let mut result = json!({"status":"unconfirmed"});
        let id = req["messageId"].as_str().unwrap_or("");
        if id
            .strip_prefix('<')
            .and_then(|s| s.strip_suffix('>'))
            .is_some_and(|s| {
                !s.is_empty()
                    && s.len() <= 498
                    && !s.contains(['<', '>'])
                    && !s.contains(char::is_whitespace)
            })
            && req["recipients"].as_array().is_some_and(|v| !v.is_empty())
        {
            let (lines, _) = imap
                .command(&format!("UID SEARCH HEADER In-Reply-To {}", quote(id)?), 0)
                .await?;
            let found = lines
                .iter()
                .find_map(|l| l.strip_prefix("* SEARCH"))
                .ok_or_else(invalid)?;
            let ids = found
                .split_whitespace()
                .map(|s| s.parse::<u32>().map_err(|_| invalid()))
                .collect::<Result<Vec<_>>>()?;
            if ids.is_empty() {
                result = json!({"status":"no_direct_reply_found"});
            }
            for uid in ids.into_iter().rev().take(20) {
                let raw = imap.fetch(uid, true).await?;
                if let Some(date) = direct_match(&raw, id, account, req, week, uid) {
                    result = json!({"status":"replied","citation":format!("{folder} · {date} · UID {uid} · UIDVALIDITY {epoch}")});
                    break;
                }
            }
        }
        out.push(result);
    }
    Ok(Value::Array(out))
}

#[test]
fn sent_reply_needs_exact_headers_and_week() {
    let req = json!({"date":"2026-12-31T12:00:00.000Z","recipients":["requester@example.invalid"]});
    let week = json!({"start":"2026-12-26","end":"2027-01-01"});
    let raw="Date: Fri, 01 Jan 2027 14:59:00 +0000\r\nFrom: me@example.invalid\r\nTo: requester@example.invalid\r\nIn-Reply-To: <abc>\r\nSubject: Re: test\r\n\r\n";
    let check = |s: &str| direct_match(s, "<abc>", "me@example.invalid", &req, &week, 2).is_some();
    assert!(check(raw));
    for (from, to) in [
        ("14:59", "15:00"),
        ("requester", "other"),
        ("me@", "them@"),
        ("<abc>", "<def>"),
    ] {
        assert!(!check(&raw.replace(from, to)));
    }
}
