// Resolve metadata at review, bytes only on confirmation. Never retry an
// ambiguous SMTP result. The comparison process has no SMTP transport.
use crate::*;
use cloud_auth::{bad, denied};
use lettre::{
    message::{header::ContentType, Attachment, MultiPart, SinglePart},
    transport::smtp::authentication::Credentials as Password,
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
};

#[derive(Clone, PartialEq)]
pub struct File {
    pub id: Uuid,
    pub name: String,
    pub path: Vec<String>,
    pub size: i64,
    pub revision: i32,
    key: Uuid,
    storage: i32,
    digest: Option<String>,
}

impl File {
    pub fn visible(&self, review: bool) -> Value {
        let mut v = json!({"path":self.path,"size":self.size,"revision":self.revision});
        if review {
            v["id"] = json!(self.id)
        } else {
            v["name"] = json!(self.name)
        }
        v
    }
}
fn changed() -> Error {
    Error(Code::CONFLICT)
}
pub async fn files(
    a: &mut Actor,
    ids: &[Uuid],
    connection: Uuid,
    grant: Option<Uuid>,
) -> Result<(Vec<File>, Option<Uuid>)> {
    if ids.is_empty() {
        return Ok((vec![], None));
    }
    if ids.len() > 10 {
        return Err(bad());
    }
    let version = if let Some(token) = grant {
        Some(sqlx::query_scalar("SELECT p.drive_attachment_version FROM personal_mail_connection p JOIN mcp_acs_tkn t ON p.account_id=t.acnt_idntfr
         WHERE p.account_id=$1 AND p.id=$2 AND t.tkn_idntfr=$3 AND t.doc_space_idntfr=$4 AND t.expry_dt>clock_timestamp()
         AND t.pkce_challenge IS NULL AND t.original_read_yn AND p.drive_attachment_enabled
         AND (t.service_scopes IS NULL OR 'mail:draft'=ANY(t.service_scopes))")
        .bind(a.uid).bind(connection).bind(token).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?)
    } else {
        None
    };
    type Row = (
        Uuid,
        String,
        Vec<String>,
        i64,
        i32,
        Uuid,
        i32,
        Option<String>,
    );
    let rows:Vec<Row>=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),
        "SELECT t.artcl_idntfr,t.artcl_nm,t.path,t.file_sz::bigint,t.cn_ver_no,t.s3_objt_key,t.storage_id,d.file_sha256
        FROM tree t JOIN doc_artcl d USING(artcl_idntfr) WHERE t.artcl_idntfr=ANY($4) AND t.s3_objt_key IS NOT NULL ORDER BY t.artcl_idntfr"))
        .bind(a.space).bind(a.uid).bind(grant.is_some()).bind(ids).fetch_all(&mut *a.tx).await?;
    if rows.len() != ids.len() {
        return Err(changed());
    }
    let mut total = 0i64;
    let mut out = Vec::new();
    for (id, name, path, size, revision, key, storage, digest) in rows {
        if size < 0 || name.chars().any(char::is_control) {
            return Err(changed());
        }
        total = total.checked_add(size).ok_or_else(changed)?;
        if total > 16 * 1024 * 1024 {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        out.push(File {
            id,
            name,
            path,
            size,
            revision,
            key,
            storage,
            digest,
        });
    }
    Ok((out, version))
}
pub async fn contents(app: &Server, refs: &[File]) -> Result<Vec<(String, Vec<u8>)>> {
    let mut out = Vec::new();
    for file in refs {
        let target = storage::resolve(app, file.storage).await?;
        let url = target
            .bucket
            .get_object(Some(&target.credentials), &file.key.to_string())
            .sign(Duration::from_secs(60));
        let res = app.http.get(url).send().await?.error_for_status()?;
        if res.content_length() != Some(file.size as u64) {
            return Err(changed());
        }
        let bytes = cloud_auth::bytes(res, file.size as usize).await?;
        if bytes.len() != file.size as usize
            || file
                .digest
                .as_ref()
                .is_some_and(|d| *d != format!("{:x}", Sha256::digest(&bytes)))
        {
            return Err(changed());
        }
        out.push((file.name.clone(), bytes));
    }
    Ok(out)
}

fn message(id: Uuid, mail: &Value, files: Vec<(String, Vec<u8>)>) -> Result<Message> {
    let mut b = Message::builder()
        .from(
            mail["from"]
                .as_str()
                .ok_or_else(bad)?
                .parse()
                .map_err(|_| bad())?,
        )
        .message_id(Some(format!("<{id}@cibo.invalid>")))
        .subject(mail["subject"].as_str().ok_or_else(bad)?);
    if let Some(reply) = mail["inReplyTo"].as_str() {
        b = b.in_reply_to(reply.to_owned())
    }
    for key in ["to", "cc", "bcc"] {
        for target in mail[key].as_array().ok_or_else(bad)? {
            let addr = target
                .as_str()
                .ok_or_else(bad)?
                .parse()
                .map_err(|_| bad())?;
            b = match key {
                "to" => b.to(addr),
                "cc" => b.cc(addr),
                _ => b.bcc(addr),
            };
        }
    }
    let text = mail["body"].as_str().ok_or_else(bad)?.to_owned();
    if files.is_empty() {
        return b
            .header(ContentType::TEXT_PLAIN)
            .body(text)
            .map_err(|_| bad());
    }
    let mut parts = MultiPart::mixed().singlepart(SinglePart::plain(text));
    for (name, bytes) in files {
        let content_type = ContentType::parse("application/octet-stream").map_err(|_| bad())?;
        parts = parts.singlepart(Attachment::new(name).body(bytes, content_type));
    }
    b.multipart(parts).map_err(|_| bad())
}

pub enum Transport {
    Local(u16),
    Smtp(Box<AsyncSmtpTransport<Tokio1Executor>>),
}
pub async fn transport(
    a: &mut Actor,
    connection: Uuid,
    mail: &Value,
    version: Uuid,
) -> Result<Transport> {
    let unavailable = || Error(Code::SERVICE_UNAVAILABLE);
    if env::var_os("CIBO_FIXTURE").is_some() {
        if mail["from"] != "robot@example.invalid"
            || ["to", "cc", "bcc"].iter().any(|k| {
                mail[*k].as_array().is_none_or(|list| {
                    list.iter()
                        .any(|v| !v.as_str().unwrap_or("").ends_with("@example.invalid"))
                })
            })
        {
            return Err(denied());
        }
        return Ok(Transport::Local(
            env::var("CIBO_CAPTURE_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .filter(|p| *p > 0)
                .ok_or_else(unavailable)?,
        ));
    }
    let (provider,address,sealed):(String,String,String)=sqlx::query_as("SELECT p.provider,p.address,p.sealed_password FROM personal_mail_connection p JOIN user_acnt a ON p.account_id=a.acnt_idntfr
        WHERE p.id=$1 AND p.account_id=$2 AND p.send_version=$3 AND p.send_enabled AND p.mcp_enabled AND a.acnt_stts_cd='active' FOR SHARE OF p,a")
        .bind(connection).bind(a.uid).bind(version).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    if mail["from"] != address || mail["provider"] != provider {
        return Err(changed());
    }
    let (host, port) = match provider.as_str() {
        "naver" => ("smtp.naver.com".to_string(), 587),
        "bizbee" => (
            env::var("CIBO_BIZBEE_SMTP_HOST").map_err(|_| unavailable())?,
            env::var("CIBO_BIZBEE_SMTP_PORT")
                .ok()
                .filter(|p| !p.is_empty())
                .unwrap_or_else(|| "587".into())
                .parse::<u16>()
                .map_err(|_| unavailable())?,
        ),
        _ => return Err(denied()),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
    {
        return Err(unavailable());
    }
    let pass = cloud_auth::open(
        &mailbox::context(a.uid, connection, &provider, &address),
        &sealed,
    )?;
    type Smtp = AsyncSmtpTransport<Tokio1Executor>;
    let builder = match port {
        465 => Smtp::relay(&host),
        587 => Smtp::starttls_relay(&host),
        _ => return Err(unavailable()),
    }
    .map_err(|_| unavailable())?;
    Ok(Transport::Smtp(Box::new(
        builder
            .port(port)
            .timeout(Some(Duration::from_secs(60)))
            .credentials(Password::new(address, pass))
            .build(),
    )))
}
impl Transport {
    pub async fn deliver(
        self,
        app: &Server,
        id: Uuid,
        m: &Value,
        files: Vec<(String, Vec<u8>)>,
    ) -> Result<bool> {
        let msg = message(id, m, files)?;
        Ok(match self {
            Transport::Local(port) => {
                let payload = json!({"id":id,"from":m["from"],"subject":m["subject"],"text":m["body"],"to":m["to"],"cc":m["cc"],"bcc":m["bcc"]});
                app.http
                    .post(format!("http://127.0.0.1:{port}/capture"))
                    .timeout(Duration::from_secs(5))
                    .json(&payload)
                    .send()
                    .await
                    .is_ok_and(|r| r.status() == Code::NO_CONTENT)
            }
            Transport::Smtp(client) => timeout(Duration::from_secs(75), client.send(msg))
                .await
                .is_ok_and(|r| r.is_ok()),
        })
    }
}

#[test]
fn blind_recipients_are_envelope_only() {
    let mail = json!({"from":"author@example.invalid","to":["recipient@example.invalid"],"cc":[],"bcc":["blind@example.invalid"],"subject":"문서","body":"본문"});
    let msg = message(
        Uuid::new_v4(),
        &mail,
        vec![("test.txt".into(), b"hello".to_vec())],
    )
    .ok()
    .unwrap();
    assert_eq!(msg.envelope().to().len(), 2);
    let wire = String::from_utf8(msg.formatted()).unwrap();
    assert!(!wire.contains("blind@example.invalid"));
    assert!(wire.contains("test.txt"));
}

// Atlas has one fixed recipient and no access to the ordinary mail draft pipeline.
pub async fn review_code(app: &Server, code: &str) -> Result<()> {
    let unavailable = || Error(Code::SERVICE_UNAVAILABLE);
    if env::var_os("CIBO_FIXTURE").is_some()
        || code.len() != 8
        || !code.bytes().all(|c| c.is_ascii_digit())
    {
        return Err(unavailable());
    }
    let dedicated = ["USER", "PASSWORD", "HOST", "PORT"]
        .iter()
        .any(|x| env::var(format!("CIBO_REVIEW_{x}")).is_ok_and(|s| !s.is_empty()));
    let (address, pass, prefix) = if dedicated {
        (
            env::var("CIBO_REVIEW_USER").map_err(|_| unavailable())?,
            env::var("CIBO_REVIEW_PASSWORD").map_err(|_| unavailable())?,
            "CIBO_REVIEW",
        )
    } else {
        if cloud_auth::origin() != "https://cibo-drive.duckdns.org" || login::master().is_empty() {
            return Err(unavailable());
        }
        let rows:Vec<(Uuid,Uuid,String,String)>=sqlx::query_as("SELECT m.account_id,m.id,m.address,m.sealed_password FROM personal_mail_connection m JOIN user_acnt a ON a.acnt_idntfr=m.account_id WHERE a.oidc_subject=$1 AND a.acnt_stts_cd='active' AND m.address='dhson@podosw.com' AND m.provider='bizbee' AND m.send_enabled AND m.mcp_enabled LIMIT 2").bind(login::master()).fetch_all(&app.pool).await?;
        let [(uid, id, address, sealed)] = rows.as_slice() else {
            return Err(unavailable());
        };
        (
            address.clone(),
            cloud_auth::open(&mailbox::context(*uid, *id, "bizbee", address), sealed)?,
            "CIBO_BIZBEE_SMTP",
        )
    };
    let host = env::var(format!("{prefix}_HOST")).map_err(|_| unavailable())?;
    let port = env::var(format!("{prefix}_PORT"))
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "587".into());
    if address.is_empty()
        || pass.is_empty()
        || host.is_empty()
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
    {
        return Err(unavailable());
    }
    let message = Message::builder()
        .from(address.parse().map_err(|_| unavailable())?)
        .to("mcp-review@theaicompany.org"
            .parse()
            .map_err(|_| unavailable())?)
        .subject("Cibo Drive demo verification")
        .body(format!("Your demo code is {code}. Expires in 5 minutes."))
        .map_err(|_| unavailable())?;
    type Smtp = AsyncSmtpTransport<Tokio1Executor>;
    let builder = match port.as_str() {
        "465" => Smtp::relay(&host),
        "587" => Smtp::starttls_relay(&host),
        _ => return Err(unavailable()),
    }
    .map_err(|_| unavailable())?;
    builder
        .timeout(Some(Duration::from_secs(20)))
        .credentials(Password::new(address, pass))
        .build()
        .send(message)
        .await
        .map_err(|_| unavailable())?;
    Ok(())
}
