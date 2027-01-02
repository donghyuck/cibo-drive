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

mod app;
mod bootstrap;
mod features;
mod platform;
mod workers;

use features::accounts::{grants, login, routes as accounts};
use features::ai::{management, routes as ai};
use features::backup::routes as backup;
use features::catalog::{classify, isbn, routes as catalog, topics};
use features::gitlab::{issue_signals, routes as gitlab, weekly};
use features::labels::{service as labels, team_labels};
use features::mail::{delivery, draft, mailbox};
use features::mcp::{discovery, operations};
use features::notes;
use features::oauth::{reviewer, routes as oauth};
use features::personal_drive::{cloud, disconnect, imports, mybox, personal, service as app_files};
use features::reader::{service as books, workbook};
use features::search::{evidence, models, rag};
use features::svn::{dav, repositories, routes as svn};
use features::team_drive::{entries, files, library, metadata, purge, records, shares, web};
use platform::statements::params;
use platform::{cloud_auth, runtime, storage};
use platform::{session::*, state::*, Error, Result};
use workers::{backup as worker, backup_plan, extraction, indexer};

#[tokio::main(worker_threads = 1)]
async fn main() {
    let mode = env::args().nth(1);
    if mode.as_deref() == Some("--backup-coverage") {
        worker::coverage().expect("coverage failed");
        return;
    }
    if mode.as_deref() == Some("--backup-worker") {
        worker::run().expect("backup worker stopped");
        return;
    }
    if mode.as_deref() == Some("--backup-snapshot") {
        if let Err(e) = worker::snapshot::create().await {
            eprintln!("Backup snapshot failed: {e}");
            std::process::exit(1);
        }
        return;
    }
    if mode.as_deref() == Some("--backup-plan") {
        backup_plan::run().expect("invalid backup plan input");
        return;
    }
    if mode.as_deref() == Some("--healthcheck") {
        runtime::check().await;
        return;
    }
    bootstrap::serve(mode).await;
}
