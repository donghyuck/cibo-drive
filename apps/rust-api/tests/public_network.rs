// No environment credentials or application data are sent by these tests.
use reqwest::{redirect::Policy, Client};
use serde_json::Value;
use std::time::Duration;
fn client() -> Client {
    Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .user_agent("CiboDrive-IntegrationCheck/1")
        .build()
        .unwrap()
}
async fn get(url: &str) -> Value {
    client()
        .get(url)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}
#[tokio::test]
#[ignore]
async fn google_keys() {
    let doc = get("https://www.googleapis.com/oauth2/v3/certs").await;
    assert!(doc["keys"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["alg"] == "RS256"
            && v["use"] == "sig"
            && v["kty"] == "RSA"
            && v["n"].is_string()
            && v["e"].is_string()));
}
#[tokio::test]
#[ignore]
async fn microsoft_discovery() {
    let doc =
        get("https://login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration")
            .await;
    for key in ["token_endpoint", "authorization_endpoint", "jwks_uri"] {
        assert!(doc[key]
            .as_str()
            .unwrap()
            .starts_with("https://login.microsoftonline.com/"));
    }
    let keys = get(doc["jwks_uri"].as_str().unwrap()).await;
    assert!(!keys["keys"].as_array().unwrap().is_empty());
}
#[tokio::test]
#[ignore]
async fn public_svn_read() {
    let r = client()
        .get("https://svn.apache.org/repos/asf/subversion/trunk/README")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let body = r.text().await.unwrap();
    assert!(body.contains("Subversion") && body.len() > 200);
}
#[tokio::test]
#[ignore]
async fn public_gitlab_project() {
    let doc = get("https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab").await;
    assert_eq!(doc["path_with_namespace"], "gitlab-org/gitlab");
    assert_eq!(doc["visibility"], "public");
}
