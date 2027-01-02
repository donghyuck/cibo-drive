use super::*;

pub(super) fn build(app: App, reads: bool) -> Router {
    if reads {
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
            .merge(notes::routes())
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
    .with_state(app)
}
