use super::*;

pub fn validate() {
    for key in [
        "CIBO_FIXTURE",
        "CIBO_SCHEMA",
        "CIBO_TEST_ASSERTION",
        "CIBO_DRIVE_TEST_PORT",
        "CIBO_SVN_PORT",
        "CIBO_DAV_TEST_PORT",
        "CIBO_GITLAB_PORT",
        "CIBO_IMAP_PORT",
        "CIBO_IMAP_TEST_CERT",
        "CIBO_IMAP_TLS_PORT",
        "CIBO_CAPTURE_PORT",
        "CIBO_EMBED_PORT",
        "CIBO_MAIL_SOURCE",
    ] {
        assert!(
            env::var_os(key).is_none(),
            "test configuration in standalone mode"
        );
    }
    let site = var("CIBO_WEB_ORIGIN");
    assert!(site.starts_with("https://") && site == cloud_auth::origin());
    assert!(!login::master().trim().is_empty() && !login::client_id().trim().is_empty());
    let key = var("CIBO_STORAGE_MASTER_KEY");
    assert!(
        key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()) && key != "63".repeat(32)
    );
}

pub async fn health(State(app): State<App>) -> Result<&'static str> {
    timeout(
        Duration::from_secs(2),
        sqlx::query("SELECT 1 FROM object_storage WHERE storage_id=1").fetch_one(&app.pool),
    )
    .await
    .map_err(|_| Error(Code::SERVICE_UNAVAILABLE))??;
    Ok("ok")
}

pub async fn check() {
    let ok = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap()
        .get("http://127.0.0.1:4000/healthz")
        .send()
        .await
        .is_ok_and(|r| r.status() == Code::OK);
    if !ok {
        std::process::exit(1)
    }
}

pub async fn shutdown() {
    let mut term =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");
    tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
}
