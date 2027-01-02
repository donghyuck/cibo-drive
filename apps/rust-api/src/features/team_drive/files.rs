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
    let (limit,store,generation):(i32,i32,i32)=sqlx::query_as("SELECT s.file_upld_lmt_mib::int,d.storage_id,o.write_generation FROM doc_artcl d JOIN doc_space s USING(doc_space_idntfr)
        JOIN object_storage o ON o.storage_id=d.storage_id AND o.owner_space_idntfr=d.doc_space_idntfr
        WHERE d.artcl_idntfr=$1 AND d.doc_space_idntfr=$2 AND d.del_grp_idntfr IS NULL AND d.s3_objt_key IS NULL AND (d.storage_id=1 OR o.connection_state='active')
        AND drive_root_allowed($3,$2,d.storage_id,'create') FOR SHARE OF d,o")
        .bind(id).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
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
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    let (current, id, epoch) = parent(&mut a, q.parent).await?;
    if (store, generation) != (id, epoch) {
        return Err(Error(Code::CONFLICT));
    }
    if size > current {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let paused:bool=sqlx::query_scalar("SELECT writes_paused FROM object_storage WHERE storage_id=$2 AND owner_space_idntfr=$1 FOR SHARE")
        .bind(a.space).bind(store).fetch_one(&mut *a.tx).await?;
    if paused {
        return Err(Error(Code::CONFLICT));
    }
    store_new(&app, a, store, q, UploadContent {file, size, digest}, Code::CREATED).await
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
    let duplicate:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM doc_artcl WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND ((up_artcl_idntfr=$2 AND artcl_nm=$3) OR (file_sha256=$4 AND file_sz=$5)))")
        .bind(a.space).bind(q.parent).bind(&q.name).bind(&digest).bind(size as i64).fetch_one(&mut *a.tx).await?;
    if duplicate {
        return Err(Error(Code::CONFLICT));
    }
    let key = Uuid::new_v4();
    let id:Uuid=sqlx::query_scalar("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256,storage_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING artcl_idntfr")
        .bind(a.space).bind(q.parent).bind(&q.name).bind(key).bind(a.uid).bind(size as i64).bind(&digest).bind(store).fetch_one(&mut *a.tx).await?;
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) SELECT artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1 AND lower(artcl_nm) ~ '[.](pdf|docx|pptx|txt|md|epub|xlsx|xlsm|csv|hwpx)$'")
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.upload',$2)").bind(a.uid).bind(id).execute(&mut *a.tx).await?;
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
    let (key,size,name,store):(Uuid,i64,String,i32)=sqlx::query_as("SELECT s3_objt_key,file_sz::bigint,artcl_nm,storage_id FROM doc_artcl
        WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL AND drive_root_allowed($3,$2,storage_id,'read')")
        .bind(id).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
    Ok((key, size, name, store))
}
pub async fn retry(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    metadata(&mut a, id).await?;
    sqlx::query("UPDATE doc_artcl_txt SET prcs_stts_cd='processing',fail_rsn=NULL WHERE artcl_idntfr=$1 AND prcs_stts_cd='failed'").bind(id).execute(&mut *a.tx).await?;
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
    let (uid,space,file,revision,storage,key,token):(Uuid,i32,Uuid,i32,i32,String,Uuid)=sqlx::query_as("DELETE FROM mcp_download_request d USING mcp_acs_tkn t WHERE d.ticket_hash=$1 AND d.expires_at>now() AND d.token_id=t.tkn_idntfr RETURNING t.acnt_idntfr,t.doc_space_idntfr,d.file_id,d.revision,d.storage_id,d.object_key,d.token_id").bind(hash(ticket)).fetch_optional(&app.pool).await?.ok_or_else(cloud_auth::denied)?;
    let (name,size):(String,Option<i64>)=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT f.artcl_nm,f.file_sz::bigint FROM tree f WHERE f.artcl_idntfr=$4 AND f.cn_ver_no=$5 AND f.storage_id=$6 AND f.s3_objt_key::text=$7 AND EXISTS(SELECT 1 FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr) JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.tkn_idntfr=$8 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$1 AND t.original_read_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND a.acnt_stts_cd='active')")).bind(space).bind(uid).bind(true).bind(file).bind(revision).bind(storage).bind(&key).bind(token).fetch_optional(&app.pool).await?.ok_or_else(cloud_auth::denied)?;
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
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    let scoped: bool = sqlx::query_scalar(
        "SELECT m.root_acl_enabled FROM lgn_ssn s JOIN user_acnt u USING(acnt_idntfr)
         JOIN doc_space_acs_authrt m USING(acnt_idntfr)
         WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND u.acnt_idntfr=$2
         AND m.doc_space_idntfr=$3 AND s.active_space_idntfr=$3 AND u.acnt_stts_cd='active'
         AND m.team_role_cd IN ('admin','editor')
         FOR SHARE OF s,u,m",
    )
    .bind(&a.digest)
    .bind(a.uid)
    .bind(a.space)
    .fetch_optional(&mut *a.tx)
    .await?
    .ok_or_else(denied)?;
    let (rev, previous, current_size, current_hash,store): (i32, Option<i32>, i64, String,i32) =
        sqlx::query_as(
            "SELECT f.cn_ver_no,f.rstr_src_ver_no,f.file_sz::bigint,f.file_sha256,f.storage_id
             FROM doc_artcl f JOIN doc_artcl p ON p.artcl_idntfr=f.up_artcl_idntfr
             WHERE f.artcl_idntfr=$1 AND f.doc_space_idntfr=$2 AND f.del_grp_idntfr IS NULL
             AND p.doc_space_idntfr=$2 AND p.del_grp_idntfr IS NULL AND p.s3_objt_key IS NULL
             AND p.storage_id=f.storage_id AND drive_root_allowed($3,$2,f.storage_id,'update') AND f.s3_objt_key IS NOT NULL
             AND f.file_sz IS NOT NULL AND f.file_sha256 IS NOT NULL FOR UPDATE OF f",
        )
        .bind(id)
        .bind(a.space).bind(a.uid)
        .fetch_one(&mut *a.tx)
        .await?;
    let target = storage::route(app, a, store).await?;
    sqlx::query(
        "SELECT 1 FROM object_storage WHERE storage_id=$2 AND owner_space_idntfr=$1
         AND NOT writes_paused FOR SHARE",
    )
    .bind(a.space)
    .bind(store)
    .fetch_optional(&mut *a.tx)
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
    sqlx::query("LOCK TABLE doc_artcl_ver IN SHARE ROW EXCLUSIVE MODE")
        .execute(&mut *a.tx)
        .await?;
    let (key, size, digest): (String, i64, String) = sqlx::query_as(
        "SELECT s3_objt_key::text,file_sz::bigint,file_sha256 FROM doc_artcl_ver
         WHERE artcl_idntfr=$1 AND cn_ver_no=$2 AND storage_id=$3",
    )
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
    sqlx::query(
        "UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,
         cn_ver_no=cn_ver_no+1,rstr_src_ver_no=$5 WHERE artcl_idntfr=$1",
    )
    .bind(id)
    .bind(new_key)
    .bind(size)
    .bind(&digest)
    .bind(src)
    .execute(&mut *a.tx)
    .await?;
    sqlx::query("DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1")
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) SELECT artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1 AND lower(artcl_nm) ~ '[.](pdf|docx|pptx|txt|md|epub|xlsx|xlsm|csv|hwpx)$'")
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.restore',$2)")
        .bind(a.uid)
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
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
    let token:Uuid=sqlx::query_scalar("SELECT t.tkn_idntfr FROM mcp_acs_tkn t JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.tkn_sha256=$1 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3 AND t.wrt_aprv_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND m.team_role_cd IN ('admin','editor') FOR UPDATE OF t").bind(&a.digest).bind(a.uid).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let folder = if let Some(v) = v.get("parentId") {
        records::id(v)?
    } else {
        sqlx::query_scalar("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr IS NULL AND storage_id=1").bind(a.space).fetch_one(&mut *a.tx).await?
    };
    let (max, store, _) = parent(a, folder).await?;
    if n > max {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let generation:i32=sqlx::query_scalar("SELECT write_generation FROM object_storage WHERE storage_id=$3 AND owner_space_idntfr=$1 AND NOT writes_paused AND ai_allowed($1,$2,'create') FOR SHARE").bind(a.space).bind(folder).bind(store).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    if sqlx::query_scalar::<_,i64>("SELECT count(*) FROM mcp_upld_req WHERE tkn_idntfr=$1 AND expry_dt>now() AND write_generation=$2").bind(token).bind(generation).fetch_one(&mut *a.tx).await?>=32{return Err(Error(Code::TOO_MANY_REQUESTS))}
    let job: Uuid = if let Some(id) = v.get("jobId") {
        sqlx::query_scalar("SELECT id FROM ai_job WHERE id=$1 AND actor=$2 AND space_id=$3 AND active_until>now() AND closed_at IS NULL FOR SHARE").bind(records::id(id)?).bind(a.uid).bind(a.space).fetch_one(&mut *a.tx).await?
    } else {
        sqlx::query_scalar("INSERT INTO ai_job(space_id,actor,client_name,title,active_until,explicit_job) SELECT doc_space_idntfr,acnt_idntfr,coalesce(oauth_clnt_id,tkn_nm),'파일 작업',now()+interval '24 hours',false FROM mcp_acs_tkn WHERE tkn_idntfr=$1 RETURNING id").bind(token).fetch_one(&mut *a.tx).await?
    };
    sqlx::query("INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256,storage_id,write_generation,job_id) VALUES($1,$2,$3,$4,$5,$6,$9,$7,$8)").bind(hash(&ticket)).bind(token).bind(folder).bind(name).bind(n as i32).bind(sha).bind(generation).bind(job).bind(store).execute(&mut *a.tx).await?;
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
    let sql="SELECT t.acnt_idntfr,t.doc_space_idntfr,u.up_artcl_idntfr,u.artcl_nm,u.file_sz::bigint,u.file_sha256,j.id,m.root_acl_enabled,u.storage_id FROM mcp_upld_req u JOIN mcp_acs_tkn t ON t.tkn_idntfr=u.tkn_idntfr JOIN user_acnt a ON a.acnt_idntfr=t.acnt_idntfr JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr JOIN ai_job j ON j.id=u.job_id AND j.actor=t.acnt_idntfr AND j.space_id=t.doc_space_idntfr JOIN object_storage s ON s.storage_id=u.storage_id AND s.owner_space_idntfr=t.doc_space_idntfr WHERE u.req_sha256=$1 AND u.expry_dt>clock_timestamp() AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor') AND NOT s.writes_paused AND u.write_generation=s.write_generation AND j.closed_at IS NULL AND j.active_until>clock_timestamp() AND u.repl_artcl_idntfr IS NULL AND u.base_sha256 IS NULL AND drive_root_allowed(t.acnt_idntfr,t.doc_space_idntfr,u.storage_id,'create') AND ai_allowed(t.doc_space_idntfr,u.up_artcl_idntfr,'create')";
    type Ticket = (Uuid, i32, Uuid, String, i64, String, Uuid, bool, i32);
    let row: Ticket = sqlx::query_as(sql)
        .bind(&key)
        .fetch_optional(&app.pool)
        .await?
        .ok_or_else(denied)?;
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
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(row.1)
        .fetch_one(&mut *tx)
        .await?;
    let checked: Ticket = sqlx::query_as(&format!("{sql} FOR UPDATE OF u FOR SHARE OF t,a,m,j,s"))
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(denied)?;
    if row != checked {
        return Err(denied());
    }

    if row.7 {
        sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT set_config('cibo.drive_actor',$1,true),set_config('cibo.drive_space',$2,true)",
        )
        .bind(row.0.to_string())
        .bind(row.1.to_string())
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("SELECT set_config('cibo.ai_job',$1,true)")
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
    let existing:Option<Uuid>=sqlx::query_scalar("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_nm=$3 AND file_sz=$4 AND file_sha256=$5 AND del_grp_idntfr IS NULL AND storage_id=$6")
        .bind(a.space).bind(row.2).bind(&row.3).bind(n).bind(&row.5).bind(store).fetch_optional(&mut *a.tx).await?;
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
        UploadContent {file, size: n as u64, digest: row.5},
        Code::OK,
    )
    .await
}

pub(crate) async fn archive(a: &mut Actor, id: Uuid, scoped: bool) -> Result<()> {
    for sql in [
        include_str!("sql/archive.sql"),
        include_str!("sql/prune-count.sql"),
    ] {
        sqlx::query(sql).bind(id).execute(&mut *a.tx).await?;
    }
    // Match Node's global retention budget regardless of the actor's root visibility.
    // Only the fixed eviction statement runs under the original role.
    if scoped {
        sqlx::query("SET LOCAL ROLE NONE")
            .execute(&mut *a.tx)
            .await?;
    }
    sqlx::query(include_str!("sql/prune-size.sql"))
        .bind(1024_i64.pow(3))
        .execute(&mut *a.tx)
        .await?;
    if scoped {
        sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
            .execute(&mut *a.tx)
            .await?;
    }
    Ok(())
}
