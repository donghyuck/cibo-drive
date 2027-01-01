//! The worker owns the queue and storage. Document codecs receive only bytes,
// a whitelisted extension and one operation, without database or bucket secrets.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use cloud_auth::{bad, upstream};
use std::process::{Command, Stdio};

const MAX_INPUT: u64 = 64 * 1024 * 1024;
const MAX_OUTPUT: u64 = 16 * 1024 * 1024;

fn row(cell: &Value) -> Option<u64> {
    cell["address"]
        .as_str()?
        .trim_start_matches(|c: char| c.is_ascii_uppercase())
        .parse()
        .ok()
}

pub fn passages(source: &[Value]) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    for (segment, s) in source.iter().enumerate() {
        let chars: Vec<_> = s["text"].as_str().ok_or_else(bad)?.chars().collect();
        let mut line = s["start"].as_u64().ok_or_else(bad)?;
        let mut offset = 0;
        while offset < chars.len() {
            let mut end = (offset + 800).min(chars.len());
            if end < chars.len() {
                let mut breaks = [0; 3];
                for i in offset..end {
                    let c = chars[i];
                    if c == '\n' {
                        breaks[1] = i + 1;
                        if s["unit"] == "chapter" || i > 0 && chars[i - 1] == '\n' {
                            breaks[0] = i + 1;
                        }
                    }
                    if c == '\u{feff}' || c.is_whitespace() && c != '\u{85}' {
                        breaks[2] = i + 1;
                    }
                }
                end = breaks
                    .into_iter()
                    .find(|n| *n >= offset + 400)
                    .unwrap_or(end);
            }
            let text: String = chars[offset..end].iter().collect();
            let lines = text.matches('\n').count() as u64;
            if !text.trim().is_empty() {
                let mut v = s.clone();
                v.as_object_mut().ok_or_else(bad)?.remove("epubMetadata");
                for field in ["cells", "tableCells"] {
                    if let Some(spans) = s[field].as_array() {
                        let mut clipped = vec![];
                        for span in spans {
                            let at = span["offset"].as_u64().ok_or_else(bad)? as usize;
                            let len = span["length"].as_u64().ok_or_else(bad)? as usize;
                            let (lo, hi) = (offset.max(at), end.min(at.saturating_add(len)));
                            if hi > lo {
                                let mut cell = span.clone();
                                cell["offset"] = json!(lo);
                                cell["length"] = json!(hi - lo);
                                clipped.push(cell);
                            }
                        }
                        v[field] = json!(clipped);
                    }
                }
                if s["unit"] == "line" {
                    v["start"] = json!(line);
                    v["end"] = json!(line + lines - u64::from(text.ends_with('\n')));
                }
                if let Some(cells) = v["cells"].as_array().filter(|v| !v.is_empty()) {
                    let first = row(&cells[0]).ok_or_else(bad)?;
                    let last = row(cells.last().unwrap()).ok_or_else(bad)?;
                    v["start"] = json!(first);
                    v["end"] = json!(last);
                }
                v["offset"] = json!(offset);
                v["segment"] = json!(segment);
                v["text"] = json!(text);
                out.push(v);
            }
            line += lines;
            offset = end;
        }
    }
    Ok(out)
}

pub(crate) async fn original(
    app: &Server,
    store: i32,
    key: Uuid,
    size: Option<i64>,
    digest: Option<&str>,
) -> Result<std::fs::File> {
    let t = storage::resolve(app, store).await?;
    let url = t
        .bucket
        .get_object(Some(&t.credentials), &key.to_string())
        .sign(Duration::from_secs(90));
    let mut res = app.http.get(url).send().await?.error_for_status()?;
    let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
    let mut n = 0u64;
    let mut sha = Sha256::new();
    while let Some(chunk) = res.chunk().await? {
        n += chunk.len() as u64;
        if n > MAX_INPUT {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        sha.update(&chunk);
        file.write_all(&chunk).await?;
    }
    if size.is_some_and(|v| v != n as i64)
        || digest.is_some_and(|v| v != format!("{:x}", sha.finalize()))
    {
        return Err(upstream());
    }
    file.flush().await?;
    file.rewind().await?;
    Ok(file.into_std().await)
}

fn codec(input: &std::fs::File, ext: &str, op: &str) -> Result<Value> {
    use std::io::{Read, Seek};
    if !matches!(
        ext,
        ".pdf"
            | ".epub"
            | ".docx"
            | ".pptx"
            | ".xlsx"
            | ".xlsm"
            | ".hwpx"
            | ".txt"
            | ".md"
            | ".csv"
    ) || !matches!(
        op,
        "" | "--pypdf" | "--thumbnail" | "--bibliography" | "--wbs"
    ) {
        return Err(bad());
    }
    let mut file = input.try_clone()?;
    file.rewind()?;
    let mut output = tempfile::tempfile()?;
    let status = Command::new("/usr/bin/timeout")
        .env_clear()
        .env("LANG", "C.UTF-8")
        .args([
            "-k",
            "2s",
            "35s",
            "/opt/codec/bin/python",
            "-I",
            "-B",
            "/opt/codec/extract.py",
            ext,
            op,
        ])
        .stdin(file)
        .stdout(output.try_clone()?)
        .stderr(Stdio::null())
        .status()?;
    if !status.success() || output.metadata()?.len() > MAX_OUTPUT {
        return Err(upstream());
    }
    output.rewind()?;
    let mut bytes = vec![];
    output.read_to_end(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(|_| upstream())
}

pub async fn decode(file: std::fs::File, ext: String, op: &'static str) -> Result<Value> {
    tokio::task::spawn_blocking(move || {
        let result = codec(&file, &ext, op);
        if ext == ".pdf"
            && op.is_empty()
            && result.as_ref().map_or(true, |v| v["retryable"] == true)
        {
            let retry = codec(&file, &ext, "--pypdf")?;
            if retry["status"] == "ready"
                || retry["status"] == "failed" && retry["retryable"] != true
            {
                return Ok(retry);
            }
        }
        result
    })
    .await
    .map_err(|_| upstream())?
}

// Only lock the pending work row. On cancellation or process loss PostgreSQL
// rolls back the result and the next worker can claim this document.
async fn claim(app: &Server, thumbnail: bool) -> Result<bool> {
    let mut tx = app.pool.begin().await?;
    type Item = (
        Uuid,
        Uuid,
        String,
        i32,
        Option<i64>,
        Option<String>,
        Option<String>,
    );
    let item:Option<Item>=sqlx::query_as("SELECT f.artcl_idntfr,f.s3_objt_key,f.artcl_nm,f.storage_id,f.file_sz::bigint,f.file_sha256,left(t.src_sctn_list->0->>'text',180)
       FROM doc_artcl_txt t JOIN doc_artcl f USING(artcl_idntfr)
       WHERE f.del_grp_idntfr IS NULL AND f.s3_objt_key IS NOT NULL AND
         CASE WHEN $1 THEN NOT t.thmb_prcs_yn AND t.prcs_stts_cd<>'processing' ELSE t.prcs_stts_cd='processing' END
       ORDER BY t.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED").bind(thumbnail).fetch_optional(&mut *tx).await?;
    let Some((id, key, name, store, size, sha, excerpt)) = item else {
        return Ok(false);
    };
    let ext = format!(
        ".{}",
        name.rsplit('.').next().unwrap_or("").to_ascii_lowercase()
    );
    let parse = async {
        let file = original(app, store, key, size, sha.as_deref()).await?;
        decode(
            file,
            ext.clone(),
            if thumbnail { "--thumbnail" } else { "" },
        )
        .await
    };
    if thumbnail {
        let image = if matches!(ext.as_str(), ".pdf" | ".docx" | ".pptx" | ".epub") {
            parse
                .await
                .ok()
                .and_then(|v| STANDARD.decode(v["image"].as_str()?).ok())
        } else {
            None
        };
        sqlx::query("UPDATE doc_artcl_txt t SET thmb_prcs_yn=true,thmb_img=$2,thmb_cn=$3 FROM doc_artcl f WHERE t.artcl_idntfr=$1 AND t.artcl_idntfr=f.artcl_idntfr AND f.storage_id=$4 AND f.s3_objt_key=$5 AND f.del_grp_idntfr IS NULL")
            .bind(id).bind(image).bind(excerpt).bind(store).bind(key).execute(&mut *tx).await?;
    } else {
        let mut data=parse.await.unwrap_or_else(|_|json!({"status":"failed","reason":"원본을 읽거나 처리할 수 없습니다. 다시 시도하세요."}));
        let state = data["status"]
            .as_str()
            .filter(|v| matches!(*v, "ready" | "empty" | "failed"))
            .ok_or_else(upstream)?
            .to_owned();
        let src = if state == "failed" {
            json!([])
        } else {
            data["segments"].take()
        };
        let parts = passages(src.as_array().ok_or_else(upstream)?)?;
        sqlx::query("UPDATE doc_artcl_txt t SET prcs_stts_cd=$2,src_sctn_list=$3,fail_rsn=$4,srch_sctn_list=$5,thmb_prcs_yn=false FROM doc_artcl f WHERE t.artcl_idntfr=$1 AND f.artcl_idntfr=t.artcl_idntfr AND f.storage_id=$6 AND f.s3_objt_key=$7 AND f.artcl_nm=$8 AND f.del_grp_idntfr IS NULL")
            .bind(id).bind(state).bind(src).bind(data["reason"].as_str()).bind(Value::Array(parts)).bind(store).bind(key).bind(name).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn run(app: App) {
    loop {
        let mut work = false;
        if !indexer::held().await {
            for thumbnail in [false, true] {
                match claim(&app, thumbnail).await {
                    Ok(v) => work |= v,
                    Err(Error(c)) => eprintln!("document worker deferred ({c})"),
                }
            }
            for result in [
                rebuild(&app).await,
                classify::next(&app).await,
                dispose(&app).await,
            ] {
                match result {
                    Ok(v) => work |= v,
                    Err(Error(c)) => eprintln!("document maintenance deferred ({c})"),
                }
            }
        }
        if !work {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

#[test]
fn retains_source_coordinates() {
    let src = json!({"unit":"line","sheet":"일정","cells":[{"address":"A8","offset":0,"length":799},{"address":"B20","offset":799,"length":3}],"start":8,"end":20,"text":"😀".repeat(802)});
    let v = passages(&[src]).unwrap();
    assert_eq!(v.len(), 2);
    assert_eq!(v[0]["end"], 20);
    assert_eq!(v[1]["start"], 20);
    assert_eq!(v[1]["cells"][0]["offset"], 800);
    assert_eq!(v[1]["cells"][0]["length"], 2);
}

async fn rebuild(app: &Server) -> Result<bool> {
    let mut tx = app.pool.begin().await?;
    let row:Option<(Uuid,Value)>=sqlx::query_as("SELECT artcl_idntfr,src_sctn_list FROM doc_artcl_txt WHERE prcs_stts_cd='ready' AND srch_sctn_list IS NULL ORDER BY artcl_idntfr LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await?;
    let Some((id, source)) = row else {
        return Ok(false);
    };
    let parts = passages(source.as_array().ok_or_else(upstream)?)?;
    sqlx::query("UPDATE doc_artcl_txt SET srch_sctn_list=$2 WHERE artcl_idntfr=$1")
        .bind(id)
        .bind(Value::Array(parts))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

// Serialize disposal with backup snapshots and retain failed entries for retry.
async fn dispose(app: &Server) -> Result<bool> {
    let mut tx = app.pool.begin().await?;
    let row:Option<(i32,String)>=sqlx::query_as("SELECT storage_id,s3_objt_key FROM objt_del_wait WHERE del_after_dt<=now() ORDER BY del_after_dt LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await?;
    let Some((store, key)) = row else {
        return Ok(false);
    };
    if !sqlx::query_scalar::<_, bool>("SELECT pg_try_advisory_xact_lock(73041,16)")
        .fetch_one(&mut *tx)
        .await?
    {
        return Ok(false);
    }
    let mut done = false;
    if let Ok(object) = Uuid::try_parse(&key) {
        let live:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM doc_artcl WHERE storage_id=$1 AND s3_objt_key=$2 UNION ALL SELECT 1 FROM doc_artcl_ver WHERE storage_id=$1 AND s3_objt_key=$2)").bind(store).bind(object).fetch_one(&mut *tx).await?;
        if !live && object.to_string() == key {
            if let Ok(target) = storage::resolve(app, store).await {
                let url = target
                    .bucket
                    .delete_object(Some(&target.credentials), &key)
                    .sign(Duration::from_secs(60));
                done = app
                    .http
                    .delete(url)
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success());
            }
        }
    }
    let update = if done {
        "DELETE FROM objt_del_wait WHERE storage_id=$1 AND s3_objt_key=$2"
    } else {
        "UPDATE objt_del_wait SET del_after_dt=now()+interval '1 minute' WHERE storage_id=$1 AND s3_objt_key=$2"
    };
    sqlx::query(update)
        .bind(store)
        .bind(key)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}
