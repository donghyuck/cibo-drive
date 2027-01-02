use super::*;

pub(super) async fn serve(mode: Option<String>) {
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
    let router = app::build(app, reads);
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
