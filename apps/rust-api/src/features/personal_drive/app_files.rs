use crate::*;
use cloud_auth::{
    bad, bytes, context, denied, endpoint, nonce, open, request, string, upstream, GOOGLE_APP,
};
use unicode_normalization::UnicodeNormalization;
const MAX: usize = 8 * 1024 * 1024;
const DRIVE: &str = "https://www.googleapis.com/drive/v3/files";
fn safe_id(s: &str) -> Result<&str> {
    if s.is_empty()
        || s.len() > 512
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err(bad());
    }
    Ok(s)
}

pub(crate) async fn check(a: &mut Actor, write: bool) -> Result<()> {
    sqlx::query("SELECT 1 FROM mcp_acs_tkn t JOIN user_acnt u USING(acnt_idntfr) WHERE t.tkn_sha256=$1 AND t.acnt_idntfr=$2 AND u.acnt_stts_cd='active' AND t.oauth_clnt_id='cibo-chatgpt' AND t.doc_space_idntfr IS NULL AND t.pkce_challenge IS NULL AND t.expry_dt>clock_timestamp() AND 'storage:read'=ANY(t.service_scopes) AND (NOT $3 OR 'storage:write'=ANY(t.service_scopes))")
        .bind(&a.digest).bind(a.uid).bind(write).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    Ok(())
}
async fn folders(a: &mut Actor) -> Result<Value> {
    let rows:Vec<(Uuid,String,String,Option<String>)>=sqlx::query_as("SELECT id,sealed_token,root_id,root_name FROM personal_drive_connection WHERE account_id=$1 AND provider='google' AND NOT reauth_required AND root_id IS NOT NULL ORDER BY created_at,id").bind(a.uid).fetch_all(&mut *a.tx).await?;
    let mut folders = vec![];
    for (id, sealed, root, name) in rows {
        let t: Value = serde_json::from_str(&open(&context("google", a.uid, id), &sealed)?)
            .map_err(|_| denied())?;
        if t["scope"] == GOOGLE_APP && t["appRoot"] == root {
            folders.push(json!({"provider":"google","drive":id,"name":name}));
        }
    }
    folders.extend(mybox::folders(a, None).await?);
    Ok(
        json!({"folders":folders,"next":if folders.is_empty(){"Connect a Google app folder or grant personal MYBOX access."}else{"Use drive and, only for MYBOX, root."}}),
    )
}
pub(crate) fn digest(id: &str, name: &str, data: &[u8], expected: Option<&str>) -> Value {
    let sha = format!("{:x}", Sha256::digest(data));
    let mut v = json!({"id":id,"name":name,"size":data.len(),"sha256":sha});
    if let Some(expected) = expected {
        v["verified"] = json!(sha.eq_ignore_ascii_case(expected));
    }
    v
}
fn attachment_url(raw: &str) -> Result<url::Url> {
    let u = url::Url::parse(raw).map_err(|_| bad())?;
    let h = u.host_str().ok_or_else(bad)?;
    let azure = h
        .strip_suffix(".blob.core.windows.net")
        .and_then(|s| {
            s.strip_prefix("oaisdmntpr")
                .or_else(|| s.strip_prefix("oaisdsorpr"))
        })
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()));
    let aws = h
        .strip_suffix(".amazonaws.com")
        .and_then(|s| s.split_once(".s3."))
        .is_some_and(|(b, r)| {
            b.starts_with("oaisdmntpr")
                && b.ends_with("aws")
                && b.len() > 13
                && !r.is_empty()
                && [b, r]
                    .iter()
                    .all(|s| s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
        });
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || !(h == "files.openai.com"
            || h == "oaiusercontent.com"
            || h.ends_with(".oaiusercontent.com")
            || azure
            || aws)
    {
        return Err(bad());
    }
    Ok(u)
}
pub(crate) async fn attachment(app: &Server, args: &Value, name: &str) -> Result<Vec<u8>> {
    let file = &args["file"];
    string(&file["file_id"]).map_err(|_| bad())?;
    let u = attachment_url(string(&file["download_url"])?)?;
    if env::var_os("CIBO_FIXTURE").is_some() && env::var_os("CIBO_DRIVE_TEST_PORT").is_none() {
        return Err(denied());
    }
    let response = app
        .http
        .get(endpoint(u.as_str()))
        .timeout(Duration::from_secs(30))
        .send()
        .await?;
    if header(response.headers(), "content-type").is_some_and(|s| s.contains("text/html")) {
        return Err(bad());
    }
    let data = bytes(response, MAX).await?;
    let ext = name
        .rsplit_once('.')
        .ok_or_else(bad)?
        .1
        .to_ascii_lowercase();
    let signature = match ext.as_str() {
        "pdf" => data.starts_with(b"%PDF-"),
        "png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => data.starts_with(b"\xff\xd8\xff"),
        "gif" => data.starts_with(b"GIF8"),
        "webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        "docx" | "pptx" | "hwpx" | "zip" | "xlsx" => {
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&data)).map_err(|_| bad())?;
            let member = match ext.as_str() {
                "xlsx" => "xl/workbook.xml",
                "docx" => "word/document.xml",
                "pptx" => "ppt/presentation.xml",
                "hwpx" => "Contents/content.hpf",
                _ => "",
            };
            let ok = member.is_empty() || zip.by_name(member).is_ok();
            ok
        }
        _ => false,
    };
    if !signature
        || args["expectedSha256"]
            .as_str()
            .is_some_and(|s| !s.eq_ignore_ascii_case(&format!("{:x}", Sha256::digest(&data))))
    {
        return Err(bad());
    }
    Ok(data)
}

pub(crate) async fn call(app: &App, a: &mut Actor, op: &str, args: &Value) -> Result<Value> {
    let write = matches!(op, "create_personal_app_file" | "save_personal_attachment");
    check(a, write).await?;
    if op == "list_personal_app_files" && args.get("drive").is_none() {
        return folders(a).await;
    }
    let id = records::id(&args["drive"])?;
    let _slot = app
        .uploads
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let name: String = args["name"].as_str().unwrap_or("").nfc().collect();
    if write
        && (name.is_empty()
            || name.trim() != name
            || name
                .chars()
                .any(|c| c == '/' || c == '\\' || c.is_control())
            || name.encode_utf16().count() > 200)
    {
        return Err(bad());
    }
    if let Some(root) = args["root"].as_str() {
        if op == "create_personal_app_file" {
            return Err(bad());
        }
        return mybox::personal(app, a, id, root, op, args, &name).await;
    }
    let (root, token) = cloud_auth::app_token(app, a, id).await?;
    safe_id(&root)?;
    let get = |path: &str| app.http.get(endpoint(path)).bearer_auth(&token);
    let marker = request(get(&format!(
        "{DRIVE}/{root}?fields=trashed,mimeType,appProperties"
    )))
    .await?;
    if marker["trashed"] != false
        || marker["mimeType"] != "application/vnd.google-apps.folder"
        || marker["appProperties"]["cibo"] != json!(id)
    {
        return Err(denied());
    }
    let filter = format!("'{root}' in parents and trashed=false");
    if op == "list_personal_app_files" {
        let q = format!("{filter} and appProperties has {{ key='cibo' and value='{id}' }}");
        let v = request(get(DRIVE).query(&[
            ("q", q.as_str()),
            ("fields", "files(id,name,size)"),
            ("orderBy", "createdTime desc"),
            ("pageSize", "50"),
        ]))
        .await?;
        check(a, false).await?;
        return Ok(json!({"files":v["files"]}));
    }
    if op == "read_personal_app_file" {
        let file = safe_id(string(&args["file"])?)?;
        let path = format!("{DRIVE}/{file}");
        let meta = request(get(&format!(
            "{path}?fields=name,size,parents,mimeType,trashed,appProperties,sha256Checksum"
        )))
        .await?;
        let size = string(&meta["size"])?.parse::<usize>().map_err(|_| bad())?;
        if size > MAX
            || meta["trashed"] != false
            || meta["appProperties"]["cibo"] != json!(id)
            || !meta["parents"]
                .as_array()
                .is_some_and(|v| v.contains(&json!(root)))
        {
            return Err(denied());
        }
        let raw = bytes(get(&format!("{path}?alt=media")).send().await?, size).await?;
        check(a, false).await?;
        if raw.len() != size || meta["sha256Checksum"] != format!("{:x}", Sha256::digest(&raw)) {
            return Err(Error(Code::CONFLICT));
        }
        if meta["mimeType"] == "text/plain" && size <= 65536 {
            return Ok(
                json!({"name":meta["name"],"content":std::str::from_utf8(&raw).map_err(|_|bad())?}),
            );
        }
        return Ok(digest(
            file,
            string(&meta["name"])?,
            &raw,
            args["expectedSha256"].as_str(),
        ));
    }
    if !write {
        return Err(denied());
    }
    let binary = op == "save_personal_attachment";
    let data = if binary {
        attachment(app, args, &name).await?
    } else {
        let text = args["text"].as_str().ok_or_else(bad)?;
        if text.is_empty()
            || text.encode_utf16().count() > 16000
            || name.len() <= 4
            || name.encode_utf16().count() > 124
            || !name.to_lowercase().ends_with(".txt")
        {
            return Err(bad());
        }
        text.as_bytes().to_vec()
    };
    if !sqlx::query_scalar::<_, bool>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,857130))",
    )
    .bind(json!([root, name]).to_string())
    .fetch_one(&mut *a.tx)
    .await?
    {
        return Err(Error(Code::CONFLICT));
    }
    let q = format!(
        "{} and (name='{}' or name='{}')",
        filter,
        name.replace('\'', "\\'"),
        name.nfd().collect::<String>().replace('\'', "\\'")
    );
    let exists = request(get(DRIVE).query(&[
        ("q", q.as_str()),
        ("fields", "files(id),nextPageToken,incompleteSearch"),
        ("pageSize", "1"),
    ]))
    .await?;
    if !exists["files"].as_array().is_some_and(Vec::is_empty)
        || exists["incompleteSearch"] == true
        || exists["nextPageToken"].is_string()
    {
        return Err(Error(Code::CONFLICT));
    }
    let boundary = nonce();
    let meta = json!({"name":name,"parents":[root],"appProperties":{"cibo":id}});
    let mime = if binary {
        "application/octet-stream"
    } else {
        "text/plain"
    };
    let sha = format!("{:x}", Sha256::digest(&data));
    let mut body=format!("--{boundary}\r\nContent-Type: application/json\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n").into_bytes();
    body.extend_from_slice(&data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    check(a, true).await?;
    let saved=request(app.http.post(endpoint("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,sha256Checksum")).bearer_auth(&token).header("content-type",format!("multipart/related; boundary={boundary}")).body(body)).await?;
    let file = safe_id(string(&saved["id"]).map_err(|_| upstream())?)?;
    let expected_size = data.len().to_string();
    let verified = saved["name"] == name
        && saved["size"] == expected_size
        && saved["sha256Checksum"] == sha;
    if binary {
        return Ok(
            json!({"created":true,"id":file,"name":name,"sourceSha256":sha,"size":data.len(),"sha256":saved["sha256Checksum"],"verified":verified}),
        );
    }
    Ok(json!({"id":file,"name":saved["name"],"verified":verified}))
}

#[test]
fn references_are_bound_to_attachment_hosts() {
    for s in [
        "https://files.openai.com/a",
        "https://a.oaiusercontent.com/b",
    ] {
        assert!(attachment_url(s).is_ok());
    }
    for s in [
        "file:///tmp/x",
        "https://oaiusercontent.com.invalid/a",
        "https://files.openai.com@other.invalid/",
        "http://files.openai.com/",
    ] {
        assert!(attachment_url(s).is_err());
    }
}
