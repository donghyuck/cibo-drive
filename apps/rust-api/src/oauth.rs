use super::*;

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
            "issuer":ORIGIN, "authorization_response_iss_parameter_supported":true,
            "authorization_endpoint":format!("{ORIGIN}/api/oauth/authorize"),
            "registration_endpoint":format!("{ORIGIN}/api/oauth/register"),
            "token_endpoint":format!("{ORIGIN}/api/oauth/token"),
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
        "resource":format!("{ORIGIN}/api/{resource}"), "authorization_servers":[ORIGIN],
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

#[derive(Deserialize)]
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
    let client = body.client_id.as_deref().unwrap_or("");
    if !matches!(
        client,
        "cibo-chatgpt" | "cibo-codex" | "cibo-knowledge" | "cibo-claude" | "cibo-gemini"
    ) {
        return Ok(invalid("invalid_client"));
    }
    let knowledge = client == "cibo-knowledge";
    let resource = format!(
        "{ORIGIN}/api/{}",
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
    let grant: Option<(Uuid, bool, bool, bool, Option<Vec<String>>)> =
        sqlx::query_as(include_str!("rotate.sql"))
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
