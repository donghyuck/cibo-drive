use super::*;

#[derive(Deserialize)]
pub struct Upload {
    parent: Uuid,
    name: String,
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
async fn parent(a: &mut Actor, id: Uuid) -> Result<u64> {
    // Only the single default test bucket is supported. Never route another storage to it.
    let limit:i32=sqlx::query_scalar("SELECT s.file_upld_lmt_mib::int FROM doc_artcl d JOIN doc_space s USING(doc_space_idntfr)
        WHERE d.artcl_idntfr=$1 AND d.doc_space_idntfr=$2 AND d.del_grp_idntfr IS NULL AND d.s3_objt_key IS NULL AND d.storage_id=1
        AND drive_root_allowed($3,$2,d.storage_id,'create')")
        .bind(id).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
    Ok(limit.clamp(0, 64) as u64 * 1024 * 1024)
}
pub async fn upload(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Upload>,
    body: Body,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    validate(&q.name)?;
    if header(&h, "content-type") != Some("application/octet-stream") {
        return Err(Error(Code::BAD_REQUEST));
    }
    if header(&h, "content-encoding").unwrap_or("identity") != "identity" {
        return Err(Error(Code::UNSUPPORTED_MEDIA_TYPE));
    }
    let limit = parent(&mut a, q.parent).await?;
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
    let digest = format!("{:x}", sum.finalize());
    let mut a = actor(&app, &h, false).await?;
    if original != (a.uid, a.space) {
        return Err(Error(Code::FORBIDDEN));
    }
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    if size > parent(&mut a, q.parent).await? {
        return Err(Error(Code::PAYLOAD_TOO_LARGE));
    }
    let paused:bool=sqlx::query_scalar("SELECT writes_paused FROM object_storage WHERE storage_id=1 AND owner_space_idntfr=$1 FOR SHARE")
        .bind(a.space).fetch_one(&mut *a.tx).await?;
    let duplicate:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM doc_artcl WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND ((up_artcl_idntfr=$2 AND artcl_nm=$3) OR (file_sha256=$4 AND file_sz=$5)))")
        .bind(a.space).bind(q.parent).bind(&q.name).bind(&digest).bind(size as i64).fetch_one(&mut *a.tx).await?;
    if paused || duplicate {
        return Err(Error(Code::CONFLICT));
    }
    let key = Uuid::new_v4();
    let id:Uuid=sqlx::query_scalar("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256,storage_id) VALUES($1,$2,$3,$4,$5,$6,$7,1) RETURNING artcl_idntfr")
        .bind(a.space).bind(q.parent).bind(&q.name).bind(key).bind(a.uid).bind(size as i64).bind(&digest).fetch_one(&mut *a.tx).await?;
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES ($1)")
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.upload',$2)").bind(a.uid).bind(id).execute(&mut *a.tx).await?;
    let key = key.to_string();
    let url = app
        .bucket
        .put_object(Some(&app.credentials), &key)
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
    Ok((
        Code::CREATED,
        Json(json!({"id":id,"size":size,"sha256":digest})),
    )
        .into_response())
}

pub async fn download(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let (key,size,name):(Uuid,i64,String)=sqlx::query_as("SELECT s3_objt_key,file_sz::bigint,artcl_nm FROM doc_artcl
        WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND storage_id=1 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL AND drive_root_allowed($3,$2,storage_id,'read')")
        .bind(id).bind(a.space).bind(a.uid).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    let key = key.to_string();
    let url = app
        .bucket
        .get_object(Some(&app.credentials), &key)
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
