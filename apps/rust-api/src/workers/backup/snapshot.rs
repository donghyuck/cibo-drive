// Version 3 archives for the migrated schema. Older schemas retain the reference exporter.
use crate::storage;
use futures_util::StreamExt;
use percent_encoding::percent_decode_str;
use rusty_s3::S3Action;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgConnection};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
struct Schema {
    tables: BTreeMap<String, String>,
    exclude: Vec<String>,
}

fn digest(path: &Path) -> Result<Value> {
    let mut input = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut bytes = [0; 65536];
    let mut size = 0_u64;
    loop {
        let n = input.read(&mut bytes)?;
        if n == 0 {
            break;
        }
        hash.update(&bytes[..n]);
        size += n as u64;
    }
    Ok(json!({"size":size,"sha256":format!("{:x}",hash.finalize())}))
}

fn dump(url: &url::Url, id: &str, excluded: &[String], path: &Path) -> Result<()> {
    let mut cmd = Command::new("pg_dump");
    cmd.env_clear().env("PATH", env::var("PATH")?);
    if let Ok(home) = env::var("HOME") {
        cmd.env("HOME", home);
    }
    let decode = |s: &str| percent_decode_str(s).decode_utf8().map(|v| v.into_owned());
    cmd.env("PGHOST", url.host_str().ok_or("missing database host")?)
        .env("PGPORT", url.port().unwrap_or(5432).to_string())
        .env("PGDATABASE", decode(url.path().trim_start_matches('/'))?)
        .env("PGUSER", decode(url.username())?)
        .env("PGPASSWORD", decode(url.password().unwrap_or(""))?);
    for (key, value) in url.query_pairs() {
        if matches!(key.as_ref(), "sslmode" | "sslrootcert") {
            cmd.env(format!("PG{}", key.to_ascii_uppercase()), value.as_ref());
        }
    }
    cmd.args([
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--schema=public",
    ]);
    for table in excluded {
        cmd.arg(format!("--exclude-table-data=public.{table}"));
    }
    if !cmd
        .arg(format!("--snapshot={id}"))
        .arg("--file")
        .arg(path)
        .status()?
        .success()
    {
        return Err("pg_dump failed".into());
    }
    Ok(())
}

pub(super) async fn download(
    client: &reqwest::Client,
    dir: &Path,
    row: &mut Value,
    bindings: &BTreeMap<i32, Value>,
) -> Result<()> {
    let id = i32::try_from(row["storageId"].as_u64().ok_or("missing storage ID")?)?;
    let key = row["key"].as_str().ok_or("missing object key")?;
    if id < 1 || uuid::Uuid::parse_str(key)?.to_string() != key {
        return Err("invalid object reference".into());
    }
    let binding = bindings.get(&id).ok_or("unknown storage")?;
    let target = storage::from_row(id, binding).map_err(|_| "storage configuration unavailable")?;
    let url = target
        .bucket
        .get_object(Some(&target.credentials), key)
        .sign(Duration::from_secs(120));
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "object download failed")?;
    if response.status() != reqwest::StatusCode::OK {
        return Err("storage refused download".into());
    }
    let length = response.content_length().ok_or("missing object length")?;
    if !row["size"].is_null() && row["size"] != length {
        return Err("object size mismatch".into());
    }
    let folder = dir.join(id.to_string());
    fs::create_dir_all(&folder)?;
    let path = folder.join(key);
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    let mut hash = Sha256::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let bytes = chunk.map_err(|_| "incomplete object")?;
        hash.update(&bytes);
        file.write_all(&bytes)?;
    }
    file.sync_all()?;
    let actual = digest(&path)?;
    if actual["size"] != length
        || actual["sha256"] != format!("{:x}", hash.finalize())
        || (!row["sha256"].is_null() && row["sha256"] != actual["sha256"])
    {
        return Err("object integrity mismatch".into());
    }
    row["sha256"] = actual["sha256"].clone();
    row["size"] = actual["size"].clone();
    Ok(())
}

pub async fn create() -> Result<()> {
    let path = env::args_os().nth(2).ok_or("missing backup directory")?;
    let dir = Path::new(&path);
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    let objects = dir.join("objects");
    fs::create_dir(&objects)?;
    let schema: Schema = serde_json::from_str(include_str!("schema.json"))?;
    let dsn = env::var("DATABASE_URL")?;
    let url = url::Url::parse(&dsn)?;
    let mut db = PgConnection::connect(&dsn)
        .await
        .map_err(|_| "database unavailable")?;
    sqlx::query("SELECT pg_advisory_lock_shared(73041,16)")
        .execute(&mut db)
        .await?;
    let mut tx = db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL TIME ZONE 'UTC'")
        .execute(&mut *tx)
        .await?;
    let (id, database): (String, String) =
        sqlx::query_as("SELECT pg_export_snapshot(), current_database()")
            .fetch_one(&mut *tx)
            .await?;
    let at: String = sqlx::query_scalar(
        "SELECT to_char(transaction_timestamp(),'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&mut *tx)
    .await?;
    let tables: Vec<String> =
        sqlx::query_scalar("SELECT tablename::text FROM pg_tables WHERE schemaname='public'")
            .fetch_all(&mut *tx)
            .await?;
    let expected: BTreeSet<_> = schema.tables.keys().chain(&schema.exclude).collect();
    if expected != tables.iter().collect() {
        return Err("unexpected schema, review backup coverage".into());
    }
    let mut state = json!({});
    for (table, pk) in &schema.tables {
        let sql = format!("SELECT jsonb_build_object('count', count(*), 'sha256',
            encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'),'' ORDER BY {pk}),''),'UTF8')),'hex')) FROM public.{table} t");
        let value: Value = sqlx::query_scalar(&sql).fetch_one(&mut *tx).await?;
        state[table.as_str()] = value;
    }
    let bindings: BTreeMap<i32, Value> = sqlx::query_as::<_, (i32, Value)>(
        "SELECT storage_id,to_jsonb(s) FROM public.object_storage s",
    )
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    let mut files: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('id',artcl_idntfr,'key',s3_objt_key,'storageId',storage_id,'size',file_sz,'sha256',file_sha256) FROM public.doc_artcl WHERE s3_objt_key IS NOT NULL ORDER BY artcl_idntfr").fetch_all(&mut *tx).await?;
    let mut versions: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('id',artcl_idntfr,'revision',cn_ver_no,'key',s3_objt_key,'storageId',storage_id,'size',file_sz,'sha256',file_sha256) FROM public.doc_artcl_ver ORDER BY artcl_idntfr,cn_ver_no").fetch_all(&mut *tx).await?;
    if env::var("CIBO_BACKUP_DISK_CHECK").as_deref() == Ok("true") {
        let bytes: i64 = sqlx::query_scalar("SELECT pg_database_size(current_database())")
            .fetch_one(&mut *tx)
            .await?;
        let output = Command::new("df").arg("-Pk").arg(dir).output()?;
        let available: u128 = std::str::from_utf8(&output.stdout)?
            .lines()
            .nth(1)
            .and_then(|line| line.split_whitespace().nth(3))
            .ok_or("disk check failed")?
            .parse()?;
        let total: u128 = files
            .iter()
            .chain(&versions)
            .map(|f| u128::from(f["size"].as_u64().unwrap_or(64 << 20)))
            .sum();
        if !output.status.success() || available * 1024 < 2 * (bytes as u128 + total) + (256 << 20)
        {
            return Err("insufficient backup space".into());
        }
    }
    let archive = dir.join("database.dump");
    dump(&url, &id, &schema.exclude, &archive)?;
    tx.commit().await?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(600))
        .build()?;
    for file in files.iter_mut().chain(&mut versions) {
        download(&client, &objects, file, &bindings).await?;
    }
    let manifest = json!({"version":3,"at":at,"database":database,"state":state,
        "storageIds":bindings.keys().collect::<Vec<_>>(),"files":files,"versions":versions,"dump":digest(&archive)?});
    super::save(&dir.join("manifest.json"), &manifest)?;
    db.close().await?;
    Ok(())
}
