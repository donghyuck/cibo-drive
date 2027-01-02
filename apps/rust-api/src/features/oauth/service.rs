use crate::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
pub(super) const SCOPES: [&str; 11] = [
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

pub(super) fn valid_scope(request: &str) -> bool {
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

pub(super) fn callback(client: &str, uri: &str) -> bool {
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

pub(super) const PORTAL: &str = "https://chatgpt.com/connector/oauth/PlsfTqf2suSu";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes_preserve_prerequisites() {
        assert!(valid_scope("documents:read documents:write documents:edit"));
        assert!(!valid_scope("documents:read documents:edit"));
        assert!(!valid_scope("documents:read mail:send"));
        assert!(valid_scope("documents:read mail:read mail:draft mail:send"));
        assert!(!valid_scope(
            "documents:read repository:read repository:write"
        ));
        assert!(!valid_scope("documents:read storage:write"));
    }

    #[test]
    fn redirect_uris_require_an_exact_client_match() {
        assert!(callback("cibo-chatgpt", PORTAL));
        assert!(!callback("cibo-chatgpt", &format!("{PORTAL}/extra")));
        assert!(!callback("cibo-gemini", PORTAL));
    }
}
