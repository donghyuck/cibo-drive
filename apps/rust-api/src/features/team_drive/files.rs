use crate::features::team_drive::repo;
use crate::*;

#[derive(Deserialize)]
pub struct Upload {
    pub(crate) parent: Uuid,
    pub(crate) name: String,
}
fn validate(name: &str) -> Result<()> {
    if name.is_empty()
        || name.trim() != name
        || name.chars().count() > 200
        || name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
        || !matches!(
            std::path::Path::new(name)
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str(),
            "pdf" | "docx" | "pptx" | "txt" | "md" | "epub" | "xlsx" | "xlsm" | "csv" | "hwpx"
        )
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    Ok(())
}
async fn parent(a: &mut Actor, id: Uuid) -> Result<(u64, i32, i32)> {
    let (limit, store, generation): (i32, i32, i32) =
        repo::upload_parent(&mut a.tx, id, a.space, a.uid).await?;
    Ok((limit.clamp(0, 64) as u64 * 1024 * 1024, store, generation))
}
pub async fn upload(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Upload>,
    body: Body,
) -> Result<Response> {
    ingest(app, h, q, body, None).await
}
pub(crate) enum Expected {
    Blob(String),
    Size(u64),
}
pub(crate) async fn ingest(
    app: App,
    h: HeaderMap,
    q: Upload,
    body: Body,
    expected: Option<Expected>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    validate(&q.name)?;
    if header(&h, "content-type") != Some("application/octet-stream") {
        return Err(Error(Code::BAD_REQUEST));
    }
    if header(&h, "content-encoding").unwrap_or("identity") != "identity" {
        return Err(Error(Code::UNSUPPORTED_MEDIA_TYPE));
    }
    let (limit, store, generation) = parent(&mut a, q.parent).await?;
    let original = (a.uid, a.space);
    a.tx.commit().await?;
    if header(&h, "content-length")
        .and_then(|n| n.parse::<u64>().ok())
        .is_some_and(|n| n > limit)
    {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let _queue = app
        .capacity
        .try_acquire()
        .map_err(|_| Error(Code::SERVICE_UNAVAILABLE))?;
    let _slot = timeout(Duration::from_secs(60), app.uploads.acquire())
        .await
        .map_err(|_| Error(Code::SERVICE_UNAVAILABLE))?
        .unwrap();
    let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
    let mut input = body.into_data_stream();
    let mut sum = Sha256::new();
    let mut size = 0u64;
    while let Some(chunk) = timeout(Duration::from_secs(30), input.next())
        .await
        .map_err(|_| Error(Code::REQUEST_TIMEOUT))?
    {
        let chunk = chunk.map_err(|_| Error(Code::BAD_REQUEST))?;
        size += chunk.len() as u64;
        if size > limit {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        sum.update(&chunk);
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    file.rewind().await?;
    match expected {
        Some(Expected::Blob(blob)) => {
            use ring::digest;
            use tokio::io::AsyncReadExt;
            let alg = if blob.len() == 40 {
                &digest::SHA1_FOR_LEGACY_USE_ONLY
            } else {
                &digest::SHA256
            };
            let mut hash = digest::Context::new(alg);
            hash.update(format!("blob {size}\0").as_bytes());
            let mut buf = vec![0; 65536];
            loop {
                let n = file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            let actual: String = hash
                .finish()
                .as_ref()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            if actual != blob {
                return Err(Error(Code::CONFLICT));
            }
            file.rewind().await?;
        }
        Some(Expected::Size(n)) if n != size => return Err(Error(Code::CONFLICT)),
        _ => (),
    }
    let digest = format!("{:x}", sum.finalize());
    let mut a = actor(&app, &h, false).await?;
    if original != (a.uid, a.space) {
        return Err(Error(Code::FORBIDDEN));
    }
    repo::lock_upload(&mut a.tx, a.space).await?;
    let (current, id, epoch) = parent(&mut a, q.parent).await?;
    if (store, generation) != (id, epoch) {
        return Err(Error(Code::CONFLICT));
    }
    if size > current {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let paused: bool = repo::paused(&mut a.tx, a.space, store).await?;
    if paused {
        return Err(Error(Code::CONFLICT));
    }
    store_new(
        &app,
        a,
        store,
        q,
        UploadContent { file, size, digest },
        Code::CREATED,
    )
    .await
}
struct UploadContent {
    file: tokio::fs::File,
    size: u64,
    digest: String,
}
async fn store_new(
    app: &Server,
    mut a: Actor,
    store: i32,
    q: Upload,
    input: UploadContent,
    status: Code,
) -> Result<Response> {
    let UploadContent { file, size, digest } = input;
    let target = storage::route(app, &mut a, store).await?;
    let duplicate: bool = repo::duplicate()
        .bind(a.space)
        .bind(q.parent)
        .bind(&q.name)
        .bind(&digest)
        .bind(size as i64)
        .fetch_one(&mut *a.tx)
        .await?;
    if duplicate {
        return Err(Error(Code::CONFLICT));
    }
    let key = Uuid::new_v4();
    let id: Uuid = repo::create_file()
        .bind(a.space)
        .bind(q.parent)
        .bind(&q.name)
        .bind(key)
        .bind(a.uid)
        .bind(size as i64)
        .bind(&digest)
        .bind(store)
        .fetch_one(&mut *a.tx)
        .await?;
    repo::queue_text(&mut a.tx, id).await?;
    repo::log_upload(&mut a.tx, a.uid, id).await?;
    let key = key.to_string();
    let url = target
        .bucket
        .put_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(120));
    let r = app
        .http
        .put(url)
        .header("content-length", size)
        .body(reqwest::Body::wrap_stream(ReaderStream::with_capacity(
            file, 65536,
        )))
        .send()
        .await?;
    if !r.status().is_success() {
        eprintln!("S3 PUT {}", r.status());
        return Err(Error(Code::BAD_GATEWAY));
    }
    // Do not delete a possibly committed object if the commit acknowledgement was lost.
    a.tx.commit().await?;
    Ok((status, Json(json!({"id":id,"size":size,"sha256":digest}))).into_response())
}

pub async fn download(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let (key, size, name, store) = metadata(&mut a, id).await?;
    let target = storage::route(&app, &mut a, store).await?;
    a.tx.commit().await?;
    let key = key.to_string();
    let url = target
        .bucket
        .get_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(120));
    let r = app.http.get(url).send().await?;
    if !r.status().is_success() || r.content_length() != Some(size as u64) {
        return Err(Error(Code::BAD_GATEWAY));
    }
    let encoded: String = name.bytes().map(|b| format!("%{b:02X}")).collect();
    Ok(Response::builder()
        .header("content-type", "application/octet-stream")
        .header("content-length", size.to_string())
        .header(
            "content-disposition",
            format!("attachment; filename*=UTF-8''{encoded}"),
        )
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(r.bytes_stream()))
        .unwrap())
}
#[test]
fn filenames() {
    for n in ["../a.txt", "a.exe", "a.pdf/evil.txt", "x.txt\n"] {
        assert!(validate(n).is_err())
    }
    assert!(validate("업로드.txt").is_ok())
}

async fn metadata(a: &mut Actor, id: Uuid) -> Result<(Uuid, i64, String, i32)> {
    let (key, size, name, store): (Uuid, i64, String, i32) = repo::file_metadata()
        .bind(id)
        .bind(a.space)
        .bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?;
    Ok((key, size, name, store))
}
pub async fn retry(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    metadata(&mut a, id).await?;
    repo::retry_text(&mut a.tx, id).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
fn range(header: &str, n: u64) -> Option<(u64, u64)> {
    let (left, right) = header.strip_prefix("bytes=")?.split_once('-')?;
    if !left
        .bytes()
        .chain(right.bytes())
        .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let last = n.checked_sub(1)?;
    let start = if left.is_empty() {
        n.saturating_sub(right.parse().ok()?)
    } else {
        left.parse().ok()?
    };
    let end = if left.is_empty() || right.is_empty() {
        last
    } else {
        last.min(right.parse().ok()?)
    };
    (start <= end).then_some((start, end))
}
pub async fn preview(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let (key, size, name, store) = metadata(&mut a, id).await?;
    let target = storage::route(&app, &mut a, store).await?;
    a.tx.commit().await?;
    let size = u64::try_from(size).map_err(|_| Error(Code::BAD_GATEWAY))?;
    let ext = std::path::Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let pdf = ext == "pdf";
    if !matches!(ext.as_str(), "pdf" | "md" | "txt" | "docx" | "pptx") {
        return Err(Error(Code::UNSUPPORTED_MEDIA_TYPE));
    }
    let key = key.to_string();
    let url = target
        .bucket
        .get_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(120));
    if pdf {
        if size < 5 {
            return Err(Error(Code::UNPROCESSABLE_ENTITY));
        }
        let prefix = app
            .http
            .get(url.clone())
            .header("range", "bytes=0-4")
            .send()
            .await?;
        if prefix.status() != Code::PARTIAL_CONTENT || prefix.content_length() != Some(5) {
            return Err(Error(Code::BAD_GATEWAY));
        }
        if &prefix.bytes().await?[..] != b"%PDF-" {
            return Err(Error(Code::UNPROCESSABLE_ENTITY));
        }
    }
    let mut builder = Response::builder()
        .header("accept-ranges", "bytes")
        .header("x-content-type-options", "nosniff")
        .header("x-frame-options", "SAMEORIGIN")
        .header(
            "content-security-policy",
            "default-src 'none'; frame-ancestors 'self'; base-uri 'none'",
        );
    let mut request = app.http.get(url);
    let (status, length) = if h.contains_key("range") {
        let Some((start, end)) = header(&h, "range").and_then(|s| range(s, size)) else {
            return Ok(builder
                .status(416)
                .header("content-range", format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap());
        };
        request = request.header("range", format!("bytes={start}-{end}"));
        builder = builder.header("content-range", format!("bytes {start}-{end}/{size}"));
        (Code::PARTIAL_CONTENT, end - start + 1)
    } else {
        (Code::OK, size)
    };
    let r = request.send().await?;
    if r.status() != status || r.content_length() != Some(length) {
        return Err(Error(Code::BAD_GATEWAY));
    }
    Ok(builder
        .status(status)
        .header(
            "content-type",
            if pdf {
                "application/pdf"
            } else {
                "application/octet-stream"
            },
        )
        .header(
            "content-disposition",
            if pdf { "inline" } else { "attachment" },
        )
        .header("content-length", length)
        .body(Body::from_stream(r.bytes_stream()))
        .unwrap())
}
#[test]
fn single_ranges() {
    assert_eq!(range("bytes=-7", 5), Some((0, 4)));
    assert_eq!(range("bytes=2-8", 5), Some((2, 4)));
    for h in [
        "bytes=5-",
        "bytes=-0",
        "bytes=3-2",
        "bytes=1-2,3-4",
        "bytes=-",
        "bytes=+1-",
    ] {
        assert_eq!(range(h, 5), None)
    }
    assert_eq!(range("bytes=0-", 0), None);
}

// Redeem once, then recheck the current revision, grant and ancestor policies.
pub async fn redeem(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    if h.contains_key("origin") && header(&h, "origin") != Some(cloud_auth::origin().as_str()) {
        return Err(cloud_auth::denied());
    }
    let ticket = header(&h, "authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let (uid, space, file, revision, storage, key, token): (
        Uuid,
        i32,
        Uuid,
        i32,
        i32,
        String,
        Uuid,
    ) = repo::redeem_ticket()
        .bind(hash(ticket))
        .fetch_optional(&app.pool)
        .await?
        .ok_or_else(cloud_auth::denied)?;
    let (name, size): (String, Option<i64>) = repo::download_file()
        .bind(space)
        .bind(uid)
        .bind(true)
        .bind(file)
        .bind(revision)
        .bind(storage)
        .bind(&key)
        .bind(token)
        .fetch_optional(&app.pool)
        .await?
        .ok_or_else(cloud_auth::denied)?;
    let target = storage::resolve(&app, storage).await?;
    let key = Uuid::parse_str(&key)
        .map_err(|_| cloud_auth::denied())?
        .to_string();
    let url = target
        .bucket
        .get_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(120));
    let r = app.http.get(url).send().await?;
    if !r.status().is_success() || size.is_some_and(|n| r.content_length() != Some(n as u64)) {
        return Err(Error(Code::BAD_GATEWAY));
    }
    let encoded: String = name.bytes().map(|b| format!("%{b:02X}")).collect();
    Ok(Response::builder()
        .header("content-type", "application/octet-stream")
        .header(
            "content-disposition",
            format!("attachment; filename*=UTF-8''{encoded}"),
        )
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(r.bytes_stream()))
        .unwrap())
}

pub async fn restore(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let result = restore_in(&app, &mut a, id, &v).await?;
    a.tx.commit().await?;
    Ok(result)
}
pub(crate) async fn restore_in(
    app: &Server,
    a: &mut Actor,
    id: Uuid,
    v: &Value,
) -> Result<Json<Value>> {
    use cloud_auth::{bad, denied};
    let src = v["sourceRevision"].as_u64().ok_or_else(bad)?;
    let expected = v["expectedRevision"].as_u64().ok_or_else(bad)?;
    if src >= expected || expected >= i32::MAX as u64 {
        return Err(bad());
    }
    let (src, expected) = (src as i32, expected as i32);
    let _slot = app
        .uploads
        .try_acquire()
        .map_err(|_| Error(Code::SERVICE_UNAVAILABLE))?;
    repo::lock_restore(&mut a.tx, a.space).await?;
    let scoped: bool = repo::restore_session(&mut a.tx, &a.digest, a.uid, a.space)
        .await?
        .ok_or_else(denied)?;
    let (rev, previous, current_size, current_hash, store): (i32, Option<i32>, i64, String, i32) =
        repo::restore_entry()
            .bind(id)
            .bind(a.space)
            .bind(a.uid)
            .fetch_one(&mut *a.tx)
            .await?;
    let target = storage::route(app, a, store).await?;
    repo::restore_storage(&mut a.tx, a.space, store)
        .await?
        .ok_or(Error(Code::CONFLICT))?;
    if rev == expected + 1 && previous == Some(src) {
        return Ok(Json(
            json!({"id":id,"revision":rev,"size":current_size,"sha256":current_hash}),
        ));
    }
    if rev != expected {
        return Err(Error(Code::CONFLICT));
    }
    repo::lock_versions(&mut a.tx).await?;
    let (key, size, digest): (String, i64, String) = repo::version()
        .bind(id)
        .bind(src)
        .bind(store)
        .fetch_one(&mut *a.tx)
        .await?;
    if !(0..=64 * 1024 * 1024).contains(&size) {
        return Err(Error(Code::BAD_GATEWAY));
    }
    let url = target
        .bucket
        .get_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(120));
    let mut r = app
        .http
        .get(url)
        .timeout(Duration::from_secs(60))
        .send()
        .await?;
    if !r.status().is_success() || r.content_length() != Some(size as u64) {
        return Err(Error(Code::BAD_GATEWAY));
    }
    let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
    let mut sum = Sha256::new();
    let mut count = 0;
    while let Some(chunk) = r.chunk().await? {
        count += chunk.len() as i64;
        if count > size {
            return Err(Error(Code::BAD_GATEWAY));
        }
        sum.update(&chunk);
        file.write_all(&chunk).await?;
    }
    if count != size || format!("{:x}", sum.finalize()) != digest {
        return Err(Error(Code::BAD_GATEWAY));
    }
    file.flush().await?;
    file.rewind().await?;
    let new_key = Uuid::new_v4();
    archive(a, id, scoped).await?;
    repo::restore_file()
        .bind(id)
        .bind(new_key)
        .bind(size)
        .bind(&digest)
        .bind(src)
        .execute(&mut *a.tx)
        .await?;
    repo::clear_text(&mut a.tx, id).await?;
    repo::restore_text(&mut a.tx, id).await?;
    repo::log_restore(&mut a.tx, a.uid, id).await?;
    let url = target
        .bucket
        .put_object(Some(&target.credentials), &new_key.to_string())
        .sign(Duration::from_secs(120));
    let result = app
        .http
        .put(url)
        .timeout(Duration::from_secs(60))
        .header("content-length", size)
        .body(reqwest::Body::wrap_stream(ReaderStream::new(file)))
        .send()
        .await?;
    if !result.status().is_success() {
        return Err(Error(Code::BAD_GATEWAY));
    }

    Ok(Json(
        json!({"id":id,"revision":expected+1,"size":size,"sha256":digest}),
    ))
}

pub(crate) async fn issue(a: &mut Actor, v: &Value) -> Result<Value> {
    use cloud_auth::{bad, denied};
    let ticket = cloud_auth::nonce();
    let name = v["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| {
            !matches!(*s, "" | "." | "..")
                && s.encode_utf16().count() <= 200
                && !s.chars().any(|c| c.is_control() || "/\\".contains(c))
        })
        .ok_or_else(bad)?;
    let sha = v["sha256"]
        .as_str()
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .ok_or_else(bad)?;
    let n = v["size"].as_u64().ok_or_else(bad)?;
    let token: Uuid = repo::upload_token(&mut a.tx, &a.digest, a.uid, a.space)
        .await?
        .ok_or_else(denied)?;
    let folder = if let Some(v) = v.get("parentId") {
        records::id(v)?
    } else {
        repo::upload_folder(&mut a.tx, a.space).await?
    };
    let (max, store, _) = parent(a, folder).await?;
    if n > max {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let generation: i32 = repo::write_generation()
        .bind(a.space)
        .bind(folder)
        .bind(store)
        .fetch_optional(&mut *a.tx)
        .await?
        .ok_or_else(denied)?;
    if repo::ticket_count()
        .bind(token)
        .bind(generation)
        .fetch_one(&mut *a.tx)
        .await?
        >= 32
    {
        return Err(Error(Code::TOO_MANY_REQUESTS));
    }
    let job: Uuid = if let Some(id) = v.get("jobId") {
        repo::open_job()
            .bind(records::id(id)?)
            .bind(a.uid)
            .bind(a.space)
            .fetch_one(&mut *a.tx)
            .await?
    } else {
        repo::create_job().bind(token).fetch_one(&mut *a.tx).await?
    };
    repo::create_ticket()
        .bind(hash(&ticket))
        .bind(token)
        .bind(folder)
        .bind(name)
        .bind(n as i32)
        .bind(sha)
        .bind(generation)
        .bind(job)
        .bind(store)
        .execute(&mut *a.tx)
        .await?;
    Ok(
        json!({"jobId":job,"uploadUrl":format!("{}/api/mcp-uploads",cloud_auth::origin()),"method":"PUT","contentType":"application/octet-stream","uploadToken":ticket,"expiresInSeconds":600}),
    )
}
pub(crate) async fn accept(State(app): State<App>, h: HeaderMap, body: Body) -> Result<Response> {
    use cloud_auth::{bad, denied};
    let ticket = header(&h, "authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        })
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let key = hash(ticket);

    type Ticket = (Uuid, i32, Uuid, String, i64, String, Uuid, bool, i32);
    let row: Ticket = repo::ticket(&app.pool, &key).await?.ok_or_else(denied)?;
    if header(&h, "content-type") != Some("application/octet-stream")
        || header(&h, "content-encoding").unwrap_or("identity") != "identity"
        || !(0..=64 * 1024 * 1024).contains(&row.4)
    {
        return Err(bad());
    }
    let _slot = app
        .uploads
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
    let mut stream = body.into_data_stream();
    let mut sum = Sha256::new();
    let mut n = 0;
    while let Some(chunk) = timeout(Duration::from_secs(30), stream.next())
        .await
        .map_err(|_| bad())?
    {
        let chunk = chunk.map_err(|_| bad())?;
        n += chunk.len() as i64;
        if n > row.4 {
            return Err(bad());
        }
        sum.update(&chunk);
        file.write_all(&chunk).await?;
    }
    if n != row.4 || format!("{:x}", sum.finalize()) != row.5 {
        return Err(bad());
    }
    file.flush().await?;
    file.rewind().await?;
    let mut tx = app.pool.begin().await?;
    repo::lock_accept().bind(row.1).fetch_one(&mut *tx).await?;
    let checked: Ticket = repo::locked_ticket(&mut tx, &key)
        .await?
        .ok_or_else(denied)?;
    if row != checked {
        return Err(denied());
    }

    if row.7 {
        repo::restrict_role(&mut tx).await?;
        repo::set_actor()
            .bind(row.0.to_string())
            .bind(row.1.to_string())
            .execute(&mut *tx)
            .await?;
    }
    repo::set_job()
        .bind(row.6.to_string())
        .execute(&mut *tx)
        .await?;
    let mut a = Actor {
        uid: row.0,
        space: row.1,
        tx,
        digest: key,
        scopes: Some(vec![]),
        originals: false,
    };
    let (max, store, _) = parent(&mut a, row.2).await?;
    if store != row.8 {
        return Err(denied());
    }
    if n as u64 > max {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    // A repeated PUT with the same ticket and identical bytes is idempotent.
    let existing: Option<Uuid> = repo::uploaded_file()
        .bind(a.space)
        .bind(row.2)
        .bind(&row.3)
        .bind(n)
        .bind(&row.5)
        .bind(store)
        .fetch_optional(&mut *a.tx)
        .await?;
    if let Some(id) = existing {
        return Ok(Json(json!({"id":id,"size":n,"sha256":row.5})).into_response());
    }
    store_new(
        &app,
        a,
        store,
        Upload {
            parent: row.2,
            name: row.3,
        },
        UploadContent {
            file,
            size: n as u64,
            digest: row.5,
        },
        Code::OK,
    )
    .await
}

pub(crate) async fn archive(a: &mut Actor, id: Uuid, scoped: bool) -> Result<()> {
    repo::archive(a, id).await?;
    // Match Node's global retention budget regardless of the actor's root visibility.
    // Only the fixed eviction statement runs under the original role.
    if scoped {
        repo::reset_role(&mut a.tx).await?;
    }
    repo::prune_size()
        .bind(1024_i64.pow(3))
        .execute(&mut *a.tx)
        .await?;
    if scoped {
        repo::restore_role(&mut a.tx).await?;
    }
    Ok(())
}
