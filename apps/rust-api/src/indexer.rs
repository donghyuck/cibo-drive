// Optional, single-consumer queue for small UTF-8 text in the isolated bucket.
// Pending work survives restart. The object fetch and embedding calls hold no DB lock.
use super::*;

const MAX_BYTES: usize = 256 * 1024;
const MAX_SEGMENTS: usize = 256;

fn split(bytes: &[u8]) -> Option<(Vec<Value>, Vec<Value>)> {
    let text = std::str::from_utf8(bytes)
        .ok()?
        .trim_start_matches('\u{feff}');
    if text.contains('\0') || bytes.len() > MAX_BYTES {
        return None;
    }
    let mut source = Vec::new();
    let mut passages = Vec::new();
    for (n, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let entry = json!({"text":line,"unit":"line","start":n+1,"end":n+1});
        let chars: Vec<char> = line.chars().collect();
        let mut offset = 0;
        while offset < chars.len() {
            if passages.len() == MAX_SEGMENTS {
                return None;
            }
            // The source uses Unicode code points and prefers a word boundary
            // in the last half of an 800-character window (passages.ts).
            let mut end = (offset + 800).min(chars.len());
            if end < chars.len() {
                if let Some(n) = chars[offset..end]
                    .iter()
                    .rposition(|&c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
                {
                    if n >= 399 {
                        end = offset + n + 1;
                    }
                }
            }
            let part: String = chars[offset..end].iter().collect();
            if part.trim().is_empty() {
                offset = end;
                continue;
            }
            let mut passage = entry.clone();
            passage["text"] = json!(part);
            passage["segment"] = json!(source.len());
            passage["offset"] = json!(offset);
            offset = end;
            passages.push(passage);
        }
        source.push(entry);
    }
    Some((source, passages))
}

async fn fetch(app: &Server, key: Uuid, size: i64, digest: &str) -> Result<Vec<u8>> {
    let key = key.to_string();
    let url = app
        .bucket
        .get_object(Some(&app.credentials), &key)
        .sign(Duration::from_secs(60));
    let mut res = app.http.get(url).send().await?.error_for_status()?;
    let mut data = Vec::new();
    while let Some(block) = res.chunk().await? {
        if data.len() + block.len() > MAX_BYTES {
            return Err(Error(Code::PAYLOAD_TOO_LARGE));
        }
        data.extend_from_slice(&block);
    }
    if data.len() as i64 != size || format!("{:x}", Sha256::digest(&data)) != digest {
        return Err(Error(Code::BAD_GATEWAY));
    }
    Ok(data)
}

async fn next(app: &Server, cursor: &mut Option<Uuid>) -> Result<bool> {
    let row: Option<(Uuid, Uuid, i64, String)> = sqlx::query_as(
        "SELECT f.artcl_idntfr,f.s3_objt_key,f.file_sz::bigint,f.file_sha256
         FROM doc_artcl_txt t JOIN doc_artcl f USING(artcl_idntfr)
         WHERE t.prcs_stts_cd='processing' AND f.storage_id=1 AND f.del_grp_idntfr IS NULL
         AND f.file_sz BETWEEN 0 AND $1 AND f.file_sha256 IS NOT NULL AND f.s3_objt_key IS NOT NULL
         AND lower(f.artcl_nm) ~ '[.](txt|md)$' AND ai_allowed(f.doc_space_idntfr,f.artcl_idntfr,'read')
         ORDER BY (f.artcl_idntfr > $2::uuid) DESC,f.artcl_idntfr LIMIT 1",
    )
    .bind(MAX_BYTES as i64)
    .bind(*cursor)
    .fetch_optional(&app.pool)
    .await?;
    let Some((id, key, size, digest)) = row else {
        return Ok(false);
    };
    // A permanently unreadable object must not starve the rest of the queue.
    *cursor = Some(id);
    let bytes = fetch(app, key, size, &digest).await?;
    let result = split(&bytes);
    let status = match &result {
        None => "failed",
        Some((source, _)) if source.is_empty() => "empty",
        _ => "ready",
    };
    let (source, passages) = result.unwrap_or_default();
    let mut vectors = Vec::new();
    for section in &passages {
        let vec = rag::embedding(app, section["text"].as_str().unwrap()).await?;
        vectors.push(vec);
    }
    let mut tx = app.pool.begin().await?;
    // Revalidate the source and folder policy before publishing all passages atomically.
    let current = sqlx::query(
        "UPDATE doc_artcl_txt t SET prcs_stts_cd=$3,src_sctn_list=$4,srch_sctn_list=$5,
         fail_rsn=CASE WHEN $3='failed' THEN 'Unsupported text encoding or too many passages' END
         FROM doc_artcl f WHERE f.artcl_idntfr=t.artcl_idntfr AND f.artcl_idntfr=$1
         AND f.s3_objt_key=$2 AND f.storage_id=1 AND f.file_sha256=$6 AND f.del_grp_idntfr IS NULL
         AND t.prcs_stts_cd='processing' AND ai_allowed(f.doc_space_idntfr,f.artcl_idntfr,'read')",
    )
    .bind(id)
    .bind(key)
    .bind(status)
    .bind(Value::Array(source))
    .bind(Value::Array(passages))
    .bind(digest)
    .execute(&mut *tx)
    .await?;
    if current.rows_affected() == 0 {
        return Ok(false);
    }
    if status == "ready" {
        for (n, vector) in vectors.into_iter().enumerate() {
            sqlx::query(
                "INSERT INTO doc_sctn_idx(artcl_idntfr,sctn_sn,emb_vctr) VALUES ($1,$2,$3)",
            )
            .bind(id)
            .bind(n as i32)
            .bind(vector)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "UPDATE doc_artcl_txt SET idx_stts_cd='ready',idx_mdl_nm=$2 WHERE artcl_idntfr=$1",
        )
        .bind(id)
        .bind(rag::model_id())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn run(app: App) {
    let mut cursor = None;
    loop {
        let delay = match next(&app, &mut cursor).await {
            Ok(true) => continue,
            Ok(false) => 500,
            Err(Error(code)) => {
                eprintln!("text indexing deferred ({code})");
                5000
            }
        };
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
}

#[test]
fn lines_and_offsets() {
    let line = "한😀".repeat(401);
    let (src, parts) = split(format!("\u{feff}\r\n{line}\nend").as_bytes()).unwrap();
    assert_eq!(src[0]["start"], 2);
    assert_eq!(parts[1]["offset"], 800);
    assert_eq!(parts[1]["text"], "한😀");
    assert_eq!(parts[2]["segment"], 1);
    assert!(split(b"\xff").is_none());
    assert!(split(b"bad\0text").is_none());
    assert!(split("x\n".repeat(MAX_SEGMENTS + 1).as_bytes()).is_none());
}
