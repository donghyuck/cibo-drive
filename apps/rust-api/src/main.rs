//! Independent HTTP API, isolated comparison server and authenticated read worker.
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode as Code},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::StreamExt;
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{postgres::PgPoolOptions, PgPool, Postgres, Transaction};
use std::{env, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncSeekExt, AsyncWriteExt},
    sync::Semaphore,
    time::timeout,
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;
mod accounts;
mod ai;
mod app_files;
mod backup;
mod books;
mod catalog;
mod classify;
mod cloud;
mod cloud_auth;
mod dav;
mod delivery;
mod disconnect;
mod discovery;
mod draft;
mod entries;
mod evidence;
mod extraction;
mod files;
mod gitlab;
mod grants;
mod imports;
mod indexer;
mod isbn;
mod issue_signals;
mod labels;
mod library;
mod login;
mod mailbox;
mod management;
mod metadata;
mod models;
mod mybox;
mod oauth;
mod operations;
mod personal;
mod purge;
mod rag;
mod records;
mod repositories;
mod reviewer;
mod runtime;
mod shares;
mod storage;
mod svn;
mod team_labels;
mod topics;
mod web;
mod weekly;
mod workbook;

const ORIGIN: &str = "http://127.0.0.1:3000";
type Tx = Transaction<'static, Postgres>;
type App = Arc<Server>;
struct Server {
    demo: reviewer::Store,
    drafts: draft::Store,
    proposals: svn::Store,
    pool: PgPool,
    http: reqwest::Client,
    primary: Arc<storage::Target>,
    uploads: Semaphore,
    capacity: Semaphore,
}
#[derive(Debug)]
struct Error(Code);
type Result<T> = std::result::Result<T, Error>;
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.0.canonical_reason()}))).into_response()
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => Error(Code::NOT_FOUND),
            sqlx::Error::Database(ref d) if d.is_unique_violation() => Error(Code::CONFLICT),
            _ => {
                eprintln!("database operation failed: {e}");
                Error(Code::INTERNAL_SERVER_ERROR)
            }
        }
    }
}
impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Error(Code::INTERNAL_SERVER_ERROR)
    }
}
impl From<reqwest::Error> for Error {
    fn from(_: reqwest::Error) -> Self {
        Error(Code::BAD_GATEWAY)
    }
}
fn var(k: &str) -> String {
    env::var(k).expect(k)
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k)?.to_str().ok()
}
fn hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}
fn cookie(h: &HeaderMap) -> Result<String> {
    header(h, "cookie")
        .and_then(|v| {
            v.split(';')
                .find_map(|s| s.trim().strip_prefix("cibo_session="))
        })
        .filter(|s| !s.is_empty())
        .map(hash)
        .ok_or(Error(Code::UNAUTHORIZED))
}
struct Actor {
    uid: Uuid,
    space: i32,
    tx: Tx,
    digest: String,
    scopes: Option<Vec<String>>,
    originals: bool,
}
async fn actor(app: &Server, h: &HeaderMap, mcp: bool) -> Result<Actor> {
    resource_actor(app, h, mcp, false).await
}
async fn resource_actor(app: &Server, h: &HeaderMap, mcp: bool, knowledge: bool) -> Result<Actor> {
    let mut tx = app.pool.begin().await?;
    let mut resource = None;
    let (sql, key) = if mcp {
        let token = header(h, "authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| {
                (s.starts_with("cibo_mcp_") && s.len() == 52)
                    || (s.starts_with("cibo_oauth_") && s.len() == 54)
            })
            .ok_or(Error(Code::UNAUTHORIZED))?;
        if knowledge {
            if !token.starts_with("cibo_oauth_") {
                return Err(Error(Code::UNAUTHORIZED));
            }
            resource = Some(format!("{}/api/knowledge-mcp", cloud_auth::origin()));
            ("SELECT acnt_idntfr,doc_space_idntfr FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND expry_dt>now() AND pkce_challenge IS NULL AND oauth_clnt_id='cibo-knowledge' AND oauth_rsrc_url=$2 AND NOT original_read_yn AND NOT wrt_aprv_yn AND NOT edit_aprv_yn AND NOT trash_aprv_yn",hash(&format!("{}/api/knowledge-mcp\n{token}",cloud_auth::origin())))
        } else if token.starts_with("cibo_oauth_") {
            resource = Some(format!("{}/api/mcp", cloud_auth::origin()));
            ("SELECT t.acnt_idntfr,t.doc_space_idntfr FROM mcp_acs_tkn t WHERE t.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.oauth_clnt_id IS NOT NULL AND t.oauth_clnt_id<>'cibo-knowledge' AND t.oauth_rsrc_url=$2",hash(&format!("{}/api/mcp\n{token}",cloud_auth::origin())))
        } else {
            ("SELECT t.acnt_idntfr,t.doc_space_idntfr FROM mcp_acs_tkn t WHERE t.tkn_sha256=$1 AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND t.oauth_clnt_id IS NULL",hash(token))
        }
    } else {
        ("SELECT s.acnt_idntfr,coalesce(s.active_space_idntfr,(SELECT doc_space_idntfr FROM doc_space_acs_authrt m WHERE m.acnt_idntfr=s.acnt_idntfr AND m.default_yn)) FROM lgn_ssn s WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now()",cookie(h)?)
    };
    let mut lookup = sqlx::query_as(sql).bind(&key);
    if let Some(url) = resource {
        lookup = lookup.bind(url)
    }
    let (uid, space): (Uuid, Option<i32>) = lookup
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let space = space.ok_or(Error(Code::FORBIDDEN))?;
    if h.contains_key("x-cibo-team") && header(h, "x-cibo-team") != Some(space.to_string().as_str())
    {
        return Err(Error(Code::FORBIDDEN));
    }
    let scoped:bool=sqlx::query_scalar("SELECT m.root_acl_enabled FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr) WHERE a.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'")
        .bind(uid).bind(space).fetch_optional(&mut *tx).await?.ok_or(Error(Code::FORBIDDEN))?;
    let (scopes, originals) = if mcp {
        sqlx::query_as::<_,(Option<Vec<String>>,bool)>("SELECT service_scopes, original_read_yn FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND doc_space_idntfr=$3 AND expry_dt>now() AND pkce_challenge IS NULL")
          .bind(&key).bind(uid).bind(space).fetch_one(&mut *tx).await?
    } else {
        (None, false)
    };
    if scoped {
        sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT set_config('cibo.drive_actor',$1,true),set_config('cibo.drive_space',$2,true)",
        )
        .bind(uid.to_string())
        .bind(space.to_string())
        .execute(&mut *tx)
        .await?;
    }
    Ok(Actor {
        uid,
        space,
        tx,
        digest: key,
        scopes,
        originals,
    })
}
async fn me(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let info: Value = sqlx::query_scalar(include_str!("me.sql"))
        .bind(a.uid)
        .bind(a.space)
        .bind(cookie(&h)?)
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(info))
}
async fn logout(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    if let Ok(digest) = cookie(&h) {
        sqlx::query("DELETE FROM lgn_ssn WHERE ssn_tkn_sha256=$1")
            .bind(digest)
            .execute(&app.pool)
            .await?;
    }
    Ok((
        Code::NO_CONTENT,
        [(
            "set-cookie",
            "cibo_session=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict",
        )],
    )
        .into_response())
}
async fn guard(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if matches!(req.method().as_str(), "POST" | "PATCH" | "DELETE" | "PUT")
        && (!matches!(
            req.uri().path(),
            "/api/mcp"
                | "/api/knowledge-mcp"
                | "/api/mcp-uploads"
                | "/api/mybox-transfer"
                | "/api/oauth/token"
                | "/api/oauth/register"
        ) || req.headers().contains_key("origin"))
        && header(req.headers(), "origin") != Some(cloud_auth::origin().as_str())
    {
        return Code::FORBIDDEN.into_response();
    }
    // Reject missing web sessions before parsing bodies or query parameters.
    // The handler still validates expiry, user status and resource permissions.
    let path = req.uri().path();
    let public = path == "/api/oauth/reviewer"
        || path.starts_with("/api/oauth/reviewer/")
        || path.starts_with("/api/reviewer/atlas/")
        || matches!(
            path,
            "/api/config"
                | "/api/login"
                | "/api/logout"
                | "/api/mcp"
                | "/api/knowledge-mcp"
                | "/api/mcp-downloads"
                | "/api/mcp-uploads"
                | "/api/mybox-transfer"
                | "/api/oauth/register"
                | "/api/oauth/authorize"
                | "/api/oauth/token"
                | "/api/shared/view"
                | "/api/shared/download"
                | "/api/personal-drives/callback"
                | "/api/personal-drives/callback/google"
        );
    let mut r = if path.starts_with("/api/") && !public && cookie(req.headers()).is_err() {
        Error(Code::UNAUTHORIZED).into_response()
    } else {
        next.run(req).await
    };
    r.headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    r
}
#[tokio::main(worker_threads = 1)]
async fn main() {
    let mode = env::args().nth(1);
    if mode.as_deref() == Some("--healthcheck") {
        runtime::check().await;
        return;
    }
    let worker = matches!(mode.as_deref(), Some("--extract" | "--rehearse-extract"));
    let standalone = matches!(mode.as_deref(), Some("--serve" | "--extract"));
    let probe = mode.as_deref() == Some("--check-google");
    assert!(matches!(
        mode.as_deref(),
        None | Some(
            "--extract"
                | "--rehearse-extract"
                | "--serve"
                | "--check-google"
                | "--serve-reads"
                | "--rehearse"
        )
    ));
    if standalone {
        runtime::validate();
    }
    if matches!(mode.as_deref(), Some("--rehearse" | "--rehearse-extract")) {
        assert_eq!(var("CIBO_FIXTURE"), "isolated");
    }
    if probe {
        assert!(env::var_os("CIBO_FIXTURE").is_none());
    }
    let reads = probe || env::args().nth(1).as_deref() == Some("--serve-reads");
    let url = var("DATABASE_URL");
    let endpoint = reqwest::Url::parse(&var("S3_ENDPOINT")).unwrap();
    let pool = if (reads || standalone) && env::var_os("CIBO_FIXTURE").is_none() {
        use sqlx::postgres::{PgConnectOptions, PgSslMode};
        assert!(cloud_auth::origin().starts_with("https://") && !login::client_id().is_empty());
        assert!(env::var_os("CIBO_SCHEMA").is_none());
        let parsed = reqwest::Url::parse(&url).expect("invalid database configuration");
        assert!(parsed
            .query_pairs()
            .any(|(k, v)| k == "sslmode" && v == "verify-full"));
        let options = url
            .parse::<PgConnectOptions>()
            .expect("invalid database options")
            .ssl_mode(PgSslMode::VerifyFull)
            .application_name(if standalone {
                "cibo-rust-api"
            } else {
                "cibo-rust-reads"
            });
        let pool = PgPoolOptions::new()
            .max_connections(if standalone && !worker { 8 } else { 2 })
            .acquire_timeout(Duration::from_secs(6))
            .connect_with(options)
            .await
            .expect("database unavailable");
        sqlx::query("SELECT storage_id FROM object_storage LIMIT 1")
            .execute(&pool)
            .await
            .expect("missing schema");
        pool
    } else {
        assert_eq!(var("CIBO_FIXTURE"), "isolated");
        let schema = var("CIBO_SCHEMA");
        assert!(
            schema.starts_with("bench_")
                && schema.len() == 38
                && schema[6..].bytes().all(|b| b.is_ascii_hexdigit())
        );

        assert_eq!(
            reqwest::Url::parse(&url).unwrap().host_str(),
            Some("127.0.0.1")
        );
        assert_eq!(endpoint.host_str(), Some("127.0.0.1"));
        PgPoolOptions::new()
            .max_connections(10)
            .after_connect(move |conn, _| {
                let sql = format!("SET search_path TO {schema}");
                Box::pin(async move {
                    sqlx::query(&sql).execute(conn).await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await
            .unwrap()
    };
    let (bucket, credentials) = if standalone {
        let selected = storage::primary(&pool)
            .await
            .unwrap_or_else(|_| panic!("invalid primary storage binding"));
        (selected.bucket, selected.credentials)
    } else {
        let bucket = Bucket::new(
            endpoint,
            UrlStyle::Path,
            var("S3_BUCKET"),
            env::var("S3_REGION").unwrap_or_else(|_| "us-east-1".into()),
        )
        .unwrap();
        let credentials = if reads {
            Credentials::new("disabled", "disabled")
        } else {
            Credentials::new(var("S3_ACCESS_KEY_ID"), var("S3_SECRET_ACCESS_KEY"))
        };
        (bucket, credentials)
    };
    let app = Arc::new(Server {
        demo: Default::default(),
        drafts: Default::default(),
        proposals: Default::default(),
        pool,
        http: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap(),
        primary: Arc::new(storage::Target {
            bucket,
            credentials,
        }),
        uploads: Semaphore::new(1),
        capacity: Semaphore::new(9),
    });
    if worker {
        assert!(
            std::path::Path::new("/opt/codec/extract.py").is_file(),
            "document codecs unavailable"
        );
        tokio::select! { _=runtime::shutdown()=>(),_=extraction::run(app)=>() }
        return;
    }
    if probe {
        match cloud_auth::probe_google(&app, &env::args().nth(2).unwrap_or_default()).await {
            Ok(root) => println!("Google identity matches; selected root: {root}"),
            Err(Error(code)) => {
                eprintln!("Google verification unavailable ({code})");
                std::process::exit(1)
            }
        }
        return;
    }
    if !reads {
        if standalone
            || env::var("CIBO_EMBED_URL").is_ok_and(|s| s.starts_with("http://127.0.0.1:"))
        {
            if models::reload(&app).await.is_err() {
                eprintln!("embedding configuration unavailable");
            }
        } else {
            rag::init_fixture();
        }
        if standalone || env::var("CIBO_TEXT_INDEXER").as_deref() == Ok("on") {
            tokio::spawn(indexer::run(app.clone()));
        }
    }
    let router = if reads {
        let secret = var("CIBO_READ_SECRET");
        assert_eq!(secret.len(), 64);
        Router::new()
            .route(
                "/api/config",
                get(|| async { Json(json!({"clientId":login::client_id()})) }),
            )
            .merge(storage::reads())
            .merge(web::reads())
            .route("/api/admin/backup", get(backup::handle))
            .layer(axum::middleware::from_fn(
                move |req: axum::extract::Request, next: axum::middleware::Next| {
                    let allowed = header(req.headers(), "x-cibo-read-secret")
                        == Some(secret.as_str())
                        && req.method() == "GET";
                    async move {
                        if allowed {
                            next.run(req).await
                        } else {
                            Code::NOT_FOUND.into_response()
                        }
                    }
                },
            ))
    } else {
        Router::new()
            .route(
                "/api/oauth/register",
                post(oauth::register).layer(DefaultBodyLimit::max(4096)),
            )
            .route("/api/oauth/approve", post(oauth::approve))
            .route("/api/mcp-uploads", axum::routing::put(files::accept))
            .route("/api/mybox-transfer", get(mybox::redeem).put(mybox::redeem))
            .route("/api/mcp-downloads", get(files::redeem))
            .route("/api/oauth/authorize", get(oauth::authorize))
            .route("/healthz", get(runtime::health))
            .route(
                "/api/config",
                get(|| async { Json(json!({"clientId":login::client_id()})) }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                get(oauth::discovery),
            )
            .route(
                "/.well-known/oauth-protected-resource",
                get(oauth::discovery),
            )
            .route(
                "/.well-known/oauth-protected-resource/api/mcp",
                get(oauth::discovery),
            )
            .route(
                "/.well-known/oauth-protected-resource/api/knowledge-mcp",
                get(oauth::discovery),
            )
            .route(
                "/api/oauth/token",
                post(oauth::token).layer(DefaultBodyLimit::max(8192)),
            )
            .merge(web::routes())
            .merge(accounts::routes())
            .merge(catalog::routes())
            .merge(mybox::routes())
            .merge(entries::routes())
            .merge(ai::routes())
            .merge(backup::routes())
            .merge(shares::routes())
            .merge(storage::routes())
            .merge(cloud_auth::routes())
            .merge(cloud::routes())
            .merge(grants::routes())
            .merge(management::routes())
            .merge(purge::routes())
            .merge(imports::routes())
            .merge(models::routes())
            .merge(operations::routes())
            .merge(team_labels::routes())
            .merge(dav::routes())
            .merge(repositories::routes())
            .merge(disconnect::routes())
            .merge(metadata::routes())
            .merge(draft::routes())
            .merge(library::routes())
            .merge(mailbox::routes())
            .merge(reviewer::routes())
            .merge(svn::routes())
            .route("/api/gitlab/read", post(gitlab::web))
            .route("/api/search/passages", post(rag::web))
            .route("/api/me", get(me))
            .route("/api/login", post(login::login))
            .route("/api/logout", post(logout))
            .route("/api/search", get(discovery::search))
            .route("/api/mcp", post(discovery::mcp))
            .route(
                "/api/knowledge-mcp",
                post(discovery::mcp).get(discovery::knowledge_get),
            )
            .route("/api/files", post(files::upload))
            .route("/api/files/{id}/preview", get(files::preview))
            .route("/api/files/{id}/text/retry", post(files::retry))
            .route("/api/files/{id}", get(files::download))
    }
    .layer(DefaultBodyLimit::max(32768))
    .layer(axum::middleware::from_fn(guard))
    .with_state(app);
    let listener = tokio::net::TcpListener::bind(if reads {
        "127.0.0.1:4017"
    } else if standalone {
        "0.0.0.0:4000"
    } else {
        "127.0.0.1:0"
    })
    .await
    .unwrap();
    println!("READY http://{}/api/", listener.local_addr().unwrap());
    axum::serve(listener, router)
        .with_graceful_shutdown(runtime::shutdown())
        .await
        .unwrap();
}
