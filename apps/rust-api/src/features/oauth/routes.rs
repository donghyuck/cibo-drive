use crate::*;

const SCOPES: [&str; 11] = [
    "documents:read",
    "documents:write",
    "documents:edit",
    "documents:trash",
    "mail:read",
    "mail:draft",
    "mail:send",
    "repository:read",
    "repository:write",
    "storage:read",
    "storage:write",
];

pub async fn discovery(uri: axum::http::Uri) -> Json<Value> {
    let path = uri.path();
    if path.ends_with("/oauth-authorization-server") {
        return Json(json!({
            "issuer":cloud_auth::origin(), "authorization_response_iss_parameter_supported":true,
            "authorization_endpoint":format!("{}/api/oauth/authorize",cloud_auth::origin()),
            "registration_endpoint":format!("{}/api/oauth/register",cloud_auth::origin()),
            "token_endpoint":format!("{}/api/oauth/token",cloud_auth::origin()),
            "response_types_supported":["code"],
            "grant_types_supported":["authorization_code","refresh_token"],
            "token_endpoint_auth_methods_supported":["none"],
            "code_challenge_methods_supported":["S256"], "scopes_supported":SCOPES
        }));
    }
    let knowledge = path.ends_with("/knowledge-mcp");
    let resource = if knowledge { "knowledge-mcp" } else { "mcp" };
    let scopes = if knowledge { &SCOPES[..1] } else { &SCOPES[..] };
    Json(json!({
        "resource":format!("{}/api/{resource}",cloud_auth::origin()), "authorization_servers":[cloud_auth::origin()],
        "scopes_supported":scopes, "bearer_methods_supported":["header"]
    }))
}

use axum::Form;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};

fn secret() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[derive(serde::Serialize, Deserialize)]
pub struct Exchange {
    client_id: Option<String>,
    resource: Option<String>,
    grant_type: Option<String>,
    scope: Option<String>,
    code: Option<String>,
    redirect_uri: Option<String>,
    code_verifier: Option<String>,
    refresh_token: Option<String>,
}

fn invalid(reason: &str) -> Response {
    (Code::BAD_REQUEST, Json(json!({"error":reason}))).into_response()
}

fn valid_scope(request: &str) -> bool {
    let values: Vec<_> = request.split(' ').collect();
    let has = |s: &str| values.contains(&s);
    values.iter().all(|v| SCOPES.contains(v))
        && has("documents:read")
        && (!(has("documents:trash") || has("documents:edit")) || has("documents:write"))
        && (!has("mail:send") || has("mail:draft"))
        && (!has("mail:draft") || has("mail:read"))
        && (!has("repository:write") || (has("repository:read") && has("storage:read")))
        && (!has("storage:write") || has("storage:read"))
}

pub async fn token(
    State(app): State<App>,
    input: std::result::Result<Form<Exchange>, axum::extract::rejection::FormRejection>,
) -> Result<Response> {
    let Ok(Form(body)) = input else {
        return Ok(invalid("invalid_client"));
    };
    if body
        .code
        .iter()
        .chain(body.refresh_token.iter())
        .any(|s| s.starts_with("demo_"))
    {
        return Ok(
            reviewer::exchange(&app, json!(body)).unwrap_or_else(|| invalid("invalid_grant"))
        );
    }
    let client = body.client_id.as_deref().unwrap_or("");
    if !matches!(
        client,
        "cibo-chatgpt" | "cibo-codex" | "cibo-knowledge" | "cibo-claude" | "cibo-gemini"
    ) {
        return Ok(invalid("invalid_client"));
    }
    let knowledge = client == "cibo-knowledge";
    let resource = format!(
        "{}/api/{}",
        cloud_auth::origin(),
        if knowledge { "knowledge-mcp" } else { "mcp" }
    );
    if body.resource.as_ref().is_some_and(|r| r != &resource) {
        return Ok(invalid("invalid_target"));
    }
    if body
        .scope
        .as_deref()
        .is_some_and(|s| !valid_scope(s) || (knowledge && s != "documents:read"))
    {
        return Ok(invalid("invalid_scope"));
    }
    let refresh = match body.grant_type.as_deref() {
        Some("authorization_code") => false,
        Some("refresh_token") => true,
        _ => return Ok(invalid("unsupported_grant_type")),
    };
    let proof = if refresh {
        body.refresh_token
    } else {
        body.code
    }
    .unwrap_or_default();
    let safe = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
    if proof.len() != 43 || !proof.bytes().all(safe) {
        return Ok(invalid("invalid_grant"));
    }
    let verifier = body.code_verifier.unwrap_or_default();
    if !refresh
        && (!(43..=128).contains(&verifier.len())
            || !verifier.bytes().all(|b| safe(b) || b == b'.' || b == b'~')
            || body.redirect_uri.is_none())
    {
        return Ok(invalid("invalid_grant"));
    }
    let access = format!("cibo_oauth_{}", secret());
    let next = secret();
    let digest = hash(&proof);
    let mut tx = app.pool.begin().await?;
    type GrantRow = (Uuid, bool, bool, bool, Option<Vec<String>>);
    let grant: Option<GrantRow> =
        sqlx::query_as(include_str!("sql/rotate.sql"))
            .bind(&digest)
            .bind(&resource)
            .bind(hash(&format!("{resource}\n{access}")))
            .bind(hash(&next))
            .bind(client)
            .bind(refresh)
            .bind(URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())))
            .bind(body.redirect_uri)
            .fetch_optional(&mut *tx)
            .await?;
    let Some((id, write, edit, trash, services)) = grant else {
        if refresh {
            sqlx::query("DELETE FROM mcp_acs_tkn t USING mcp_rfrsh_tkn_hstry h WHERE h.rfrsh_tkn_sha256=$1 AND t.tkn_idntfr=h.tkn_idntfr AND t.oauth_rsrc_url=$2 AND t.oauth_clnt_id=$3 AND t.rfrsh_expry_dt>now()")
                .bind(digest).bind(resource).bind(client).execute(&mut *tx).await?;
            tx.commit().await?;
        }
        return Ok(invalid("invalid_grant"));
    };
    let mut granted = vec!["documents:read"];
    if write {
        granted.push("documents:write");
    }
    if edit {
        granted.push("documents:edit");
    }
    if trash {
        granted.push("documents:trash");
    }
    let services = services.unwrap_or_default();
    granted.extend(services.iter().map(String::as_str));
    if let Some(scope) = body.scope {
        let requested: std::collections::HashSet<_> = scope.split(' ').collect();
        let legacy = [
            "documents:read",
            "mail:read",
            "mail:draft",
            "mail:send",
            "repository:read",
            "repository:write",
            "storage:read",
        ];
        let old = client == "cibo-chatgpt"
            && requested.len() == legacy.len()
            && legacy.iter().all(|x| requested.contains(x))
            && (!refresh || granted.len() == 1)
            && granted.iter().all(|x| legacy.contains(x));
        if (!old && requested.iter().any(|x| !granted.contains(x)))
            || (refresh && granted.iter().any(|x| !requested.contains(x)))
        {
            tx.rollback().await?;
            return Ok(invalid("invalid_scope"));
        }
    }
    if refresh {
        sqlx::query("INSERT INTO mcp_rfrsh_tkn_hstry(rfrsh_tkn_sha256,tkn_idntfr) VALUES ($1,$2)")
            .bind(digest)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"access_token":access,"refresh_token":next,"token_type":"Bearer","expires_in":3600,"scope":granted.join(" ")})).into_response())
}

const PORTAL: &str = "https://chatgpt.com/connector/oauth/PlsfTqf2suSu";
fn callback(client: &str, uri: &str) -> bool {
    let Ok(url) = url::Url::parse(uri) else {
        return false;
    };
    let connector = "https://chatgpt.com/connector_platform_oauth_redirect";
    match client {
        "cibo-chatgpt" => uri == PORTAL || uri == connector,
        "cibo-knowledge" => uri == connector,
        "cibo-claude" => uri == "https://claude.ai/api/mcp/auth_callback",
        "cibo-codex" | "cibo-gemini" => {
            let Some((_, tail)) = uri.split_once("://") else {
                return false;
            };
            let Some((_, addr)) = tail.split_once(':') else {
                return false;
            };
            let Some((port, _)) = addr.split_once('/') else {
                return false;
            };
            if port.starts_with('0')
                || !port.bytes().all(|b| b.is_ascii_digit())
                || port.parse::<u16>().is_err()
            {
                return false;
            }
            if client == "cibo-gemini" {
                return uri == format!("http://localhost:{port}/oauth/callback");
            }
            let legacy =
                URL_SAFE_NO_PAD.encode(Sha256::digest(format!("{}/api/mcp", cloud_auth::origin())));
            let base = format!("http://127.0.0.1:{port}/callback");
            url.host_str() == Some("127.0.0.1")
                && (uri == base || uri == format!("{base}/{}", &legacy[..12]))
        }
        _ => false,
    }
}
pub async fn register(
    input: std::result::Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(mut v)) = input else {
        return invalid("invalid_client_metadata");
    };
    let Some(uri) = v["redirect_uris"][0].as_str() else {
        return invalid("invalid_client_metadata");
    };
    if uri.len() > 150
        || v["redirect_uris"] != json!([uri])
        || v["client_name"] != "Codex"
        || v["application_type"] != "native"
        || v["token_endpoint_auth_method"] != "none"
        || v["response_types"] != json!(["code"])
        || ![
            json!(["authorization_code"]),
            json!(["authorization_code", "refresh_token"]),
            json!(["refresh_token", "authorization_code"]),
        ]
        .contains(&v["grant_types"])
        || v.get("scope").is_some_and(|s| s != "documents:read")
        || v.as_object().unwrap().keys().any(|k| {
            !matches!(
                k.as_str(),
                "redirect_uris"
                    | "client_name"
                    | "application_type"
                    | "token_endpoint_auth_method"
                    | "response_types"
                    | "grant_types"
                    | "scope"
            )
        })
    {
        return invalid("invalid_client_metadata");
    }
    if !callback("cibo-codex", uri)
        || url::Url::parse(uri)
            .ok()
            .and_then(|u| u.port())
            .unwrap_or(0)
            < 1024
    {
        return invalid("invalid_redirect_uri");
    }
    v["client_id"] = json!("cibo-codex");
    v["scope"] = json!("documents:read");
    (Code::CREATED, Json(v)).into_response()
}
#[derive(serde::Serialize, Deserialize)]
pub struct Consent {
    client_id: String,
    response_type: String,
    redirect_uri: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resource: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<String>,
}
impl Consent {
    fn resource(&self) -> String {
        format!(
            "{}/api/{}",
            cloud_auth::origin(),
            if self.client_id == "cibo-knowledge" {
                "knowledge-mcp"
            } else {
                "mcp"
            }
        )
    }
    fn validate(&self) -> Result<()> {
        if self.response_type != "code"
            || self.code_challenge_method != "S256"
            || self.code_challenge.len() != 43
            || !self
                .code_challenge
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || self.state.is_empty()
            || self.state.encode_utf16().count()
                > if self.redirect_uri == PORTAL {
                    1024
                } else {
                    512
                }
            || !callback(&self.client_id, &self.redirect_uri)
            || self
                .resource
                .as_ref()
                .is_some_and(|s| s != &self.resource())
            || self.scope.as_deref().is_some_and(|s| {
                !valid_scope(s) || self.client_id == "cibo-knowledge" && s != "documents:read"
            })
        {
            return Err(cloud_auth::bad());
        }
        Ok(())
    }
}
pub async fn authorize(
    State(app): State<App>,
    h: HeaderMap,
    Query(c): Query<Consent>,
) -> Result<Response> {
    c.validate()?;
    if let Some(session) = reviewer::owner(&h) {
        return reviewer::authorize(&app, session, json!(c));
    }
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    q.append_pair("client_id", &c.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &c.redirect_uri)
        .append_pair("state", &c.state)
        .append_pair("code_challenge", &c.code_challenge)
        .append_pair("code_challenge_method", "S256");
    if let Some(r) = c.resource {
        q.append_pair("resource", &r);
    }
    if let Some(s) = c.scope {
        q.append_pair("scope", &s);
    }
    q.append_pair("cibo_oauth", "1");
    Ok(
        axum::response::Redirect::to(&format!("{}/#{}", cloud_auth::origin(), q.finish()))
            .into_response(),
    )
}
pub async fn approve(
    State(app): State<App>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    use cloud_auth::{bad, denied};
    let mut a = management::member(&app, &h, false).await?;
    let c: Consent = serde_json::from_value(v.clone()).map_err(|_| bad())?;
    c.validate()?;
    let mut redirect = url::Url::parse(&c.redirect_uri).map_err(|_| bad())?;
    redirect
        .query_pairs_mut()
        .append_pair("state", &c.state)
        .append_pair("iss", &cloud_auth::origin());
    if v["approve"] == false {
        redirect
            .query_pairs_mut()
            .append_pair("error", "access_denied");
        return Ok(Json(json!({"redirect":redirect.as_str()})));
    }
    let knowledge = c.client_id == "cibo-knowledge";
    let chat = c.client_id == "cibo-chatgpt";
    if a.space.is_none() && knowledge || v.get("spaceId").is_some_and(|s| *s != json!(a.space)) {
        return Err(denied());
    }
    if v["approve"] != true {
        return Err(bad());
    }
    let requested: Vec<_> = c
        .scope
        .as_deref()
        .unwrap_or("documents:read")
        .split(' ')
        .collect();
    let selected: Vec<String> = if v["serviceScopes"].is_null() {
        vec![]
    } else {
        serde_json::from_value(v["serviceScopes"].clone()).map_err(|_| bad())?
    };
    if selected
        .iter()
        .any(|s| !SCOPES[4..].contains(&s.as_str()) || !requested.contains(&s.as_str()))
        || !selected.is_empty() && !valid_scope(&format!("documents:read {}", selected.join(" ")))
    {
        return Err(bad());
    }
    let grants: Vec<String> = SCOPES[4..]
        .iter()
        .filter(|s| selected.iter().any(|x| x == **s))
        .map(|s| s.to_string())
        .collect();
    let has = |s: &str| grants.iter().any(|g| g == s);
    let personal = has("mail:read")
        && v["approvePersonalMail"] == true
        && (chat || c.client_id == "cibo-codex");
    let team = |s: &str| v["readOnlyTeam"] != true && requested.contains(&s);
    let (write, edit, trash, originals) = (
        team("documents:write"),
        team("documents:edit"),
        team("documents:trash"),
        v["approveOriginals"] == true,
    );
    if a.space.is_none()
        && (write
            || edit
            || trash
            || originals
            || !chat && (has("storage:write") || has("storage:read"))
            || has("repository:write")
            || has("mail:read") && !personal)
        || chat && !write && originals
        || write && v["approveWrite"] != true
        || edit && v["approveEdit"] != true
        || trash && v["approveTrash"] != true
    {
        return Err(denied());
    }
    let name = match c.client_id.as_str() {
        "cibo-codex" => "Codex",
        "cibo-claude" => "Claude",
        "cibo-gemini" => "Gemini CLI",
        "cibo-knowledge" => "Cibo Knowledge",
        "cibo-chatgpt" => "ChatGPT",
        _ => return Err(bad()),
    };
    let stable = chat && (c.redirect_uri == PORTAL || v["webCatalog"] == true);
    let label = format!(
        "{name}{} · {}",
        if stable { " · Web 0.2.7" } else { "" },
        if trash {
            "휴지통 관리"
        } else if edit {
            "파일 편집"
        } else if write {
            "읽기 및 쓰기"
        } else {
            "브라우저 로그인"
        }
    );
    // Serialize token quota checks without upgrading shared account locks.
    sqlx::query("SELECT pg_advisory_xact_lock(73041,hashtext($1))")
        .bind(a.uid.to_string())
        .execute(&mut *a.tx)
        .await?;
    if let Some(space) = a.space {
        sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND (NOT $3 OR team_role_cd IN ('admin','editor')) FOR SHARE").bind(a.uid).bind(space).bind(write).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    }
    sqlx::query(
        "DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND coalesce(rfrsh_expry_dt,expry_dt)<=now()",
    )
    .bind(a.uid)
    .execute(&mut *a.tx)
    .await?;
    if sqlx::query_scalar::<_, i64>("SELECT count(*) FROM mcp_acs_tkn WHERE acnt_idntfr=$1")
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?
        >= 10
    {
        return Err(Error(Code::CONFLICT));
    }
    let code = secret();
    sqlx::query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,expry_dt,oauth_rsrc_url,oauth_redirect_url,pkce_challenge,oauth_clnt_id,wrt_aprv_yn,edit_aprv_yn,trash_aprv_yn,original_read_yn,personal_mail_yn,service_scopes,personal_naver_yn) VALUES($1,$2,$8,$3,now()+interval '3 minutes',$4,$5,$6,$7,$9,$10,$11,$12,$13,$14,$15)").bind(a.uid).bind(a.space).bind(hash(&code)).bind(c.resource()).bind(&c.redirect_uri).bind(&c.code_challenge).bind(&c.client_id).bind(label).bind(write).bind(edit).bind(trash).bind(!knowledge&&originals).bind(personal).bind(grants).bind(a.space.is_none()&&personal&&v["approveNaverMail"]==true).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    redirect.query_pairs_mut().append_pair("code", &code);
    Ok(Json(json!({"redirect":redirect.as_str()})))
}
