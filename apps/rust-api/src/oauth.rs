use super::*;

const SCOPES: [&str; 11] = [
    "documents:read", "documents:write", "documents:edit", "documents:trash",
    "mail:read", "mail:draft", "mail:send", "repository:read", "repository:write",
    "storage:read", "storage:write",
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
