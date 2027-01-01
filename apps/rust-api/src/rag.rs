use super::*;
use std::collections::HashMap;

pub fn port() -> Option<u16> {
    env::var("CIBO_EMBED_PORT")
        .ok()?
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
}
fn model() -> String {
    env::var("CIBO_EMBED_MODEL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "fixture".into())
}
fn dim() -> usize {
    env::var("CIBO_EMBED_DIMENSIONS")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|d| (1..=8192).contains(d))
        .unwrap_or(3)
}
pub fn model_id() -> String {
    format!("{}@{}", model(), dim())
}
pub fn terms(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    let mut korean = false;
    for c in q.to_lowercase().chars().chain([' ']) {
        let hangul = ('가'..='힣').contains(&c);
        if !word.is_empty() && (hangul != korean || (!hangul && !c.is_ascii_alphanumeric())) {
            if korean {
                for suffix in [
                    "에서는",
                    "에서",
                    "에게",
                    "으로",
                    "에는",
                    "은",
                    "는",
                    "을",
                    "를",
                    "이",
                    "가",
                    "에",
                    "의",
                    "과",
                    "와",
                    "한",
                ] {
                    if let Some(stem) = word.strip_suffix(suffix).filter(|s| s.chars().count() >= 2)
                    {
                        word = stem.to_owned();
                        break;
                    }
                }
            }
            if word.chars().count() > 1
                && !matches!(
                    word.as_str(),
                    "무엇"
                        | "무슨"
                        | "어떤"
                        | "어떻게"
                        | "이유"
                        | "인가요"
                        | "하나요"
                        | "알려줘"
                        | "하는"
                        | "대한"
                )
                && !out.contains(&word)
            {
                out.push(word.clone());
                if out.len() == 16 {
                    break;
                }
            }
            word.clear();
        }
        if hangul || c.is_ascii_alphanumeric() {
            word.push(c);
        }
        korean = hangul;
    }
    out
}

pub async fn embedding(app: &Server, q: &str) -> Result<Vec<f32>> {
    let port = port().ok_or(Error(Code::SERVICE_UNAVAILABLE))?;
    let url = format!("http://127.0.0.1:{port}/v1/embeddings");
    let body = json!({"model":model(),"input":[q],"encoding_format":"float"});
    let mut res = app
        .http
        .post(url)
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await?
        .error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(b) = res.chunk().await? {
        if bytes.len() + b.len() > 262144 {
            return Err(Error(Code::BAD_GATEWAY));
        }
        bytes.extend_from_slice(&b);
    }
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| Error(Code::BAD_GATEWAY))?;
    let vector: Vec<f32> = serde_json::from_value(v["data"][0]["embedding"].clone())
        .map_err(|_| Error(Code::BAD_GATEWAY))?;
    if v["model"] != model()
        || v["data"][0]["index"] != 0
        || vector.len() != dim()
        || !vector.iter().all(|n| n.is_finite())
        || vector.iter().all(|n| *n == 0.0)
    {
        return Err(Error(Code::BAD_GATEWAY));
    }
    Ok(vector)
}

pub async fn web(
    State(app): State<App>,
    h: HeaderMap,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args["compare"] == true {
        return Ok(Json(books::compare(&app, &mut a, &args, false).await?));
    }
    Ok(Json(search(&app, &mut a, &args, false).await?))
}
pub async fn search(app: &Server, a: &mut Actor, args: &Value, ai: bool) -> Result<Value> {
    scoped(app, a, args, ai, None).await
}
pub async fn scoped(
    app: &Server,
    a: &mut Actor,
    args: &Value,
    ai: bool,
    label: Option<Uuid>,
) -> Result<Value> {
    let bad = || Error(Code::BAD_REQUEST);
    let q = args["question"].as_str().ok_or_else(bad)?.trim();
    if q.is_empty() || q.encode_utf16().count() > 2000 {
        return Err(bad());
    }
    let file = args.get("fileId").map(records::id).transpose()?;
    let folder = args.get("folderId").map(records::id).transpose()?;
    let limit = args
        .get("limit")
        .map_or(Some(5), Value::as_i64)
        .ok_or_else(bad)?;
    if !(1..=10).contains(&limit) {
        return Err(bad());
    }
    let (unit, start, end) = if let Some(range) = args.get("range") {
        let start = range["start"].as_i64().ok_or_else(bad)?;
        let end = range["end"].as_i64().ok_or_else(bad)?;
        let unit = range["unit"].as_str().ok_or_else(bad)?;
        if !matches!(unit, "page" | "chapter") || start < 1 || end < start || end > i32::MAX as i64
        {
            return Err(bad());
        }
        (Some(unit), start as i32, end as i32)
    } else {
        (None, 0, 0)
    };
    if args["compare"] == true || args["fields"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(Error(Code::NOT_IMPLEMENTED));
    }
    let vector = embedding(app, q).await?;
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(&mut *a.tx)
        .await?;
    let mut rows: Vec<Value> =
        sqlx::query_scalar(concat!(include_str!("tree.sql"), include_str!("rag.sql")))
            .bind(a.space)
            .bind(a.uid)
            .bind(ai)
            .bind(model_id())
            .bind(file)
            .bind(folder)
            .bind(args["keyword"].as_str())
            .bind(args["documentType"].as_str())
            .bind(args["officeFormat"].as_str())
            .bind(&a.digest)
            .bind(vector)
            .bind(terms(q))
            .bind(unit)
            .bind(start)
            .bind(end)
            .bind(limit)
            .bind(label)
            .fetch_all(&mut *a.tx)
            .await?;
    if rows.is_empty() {
        return Ok(json!({"results":[]}));
    }
    let mut index = HashMap::new();
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut citations = vec![];
    for (i, r) in rows.iter_mut().enumerate() {
        let id = records::id(&r["fileId"])?;
        let name = r["name"].as_str().unwrap_or("").to_lowercase();
        let len = r["text"].as_str().unwrap_or("").chars().count();
        let mut url = format!(
            "{}/?file={id}&segment={}&offset={}&length={len}",cloud_auth::origin(),
            r["segment"], r["offset"]
        );
        let reader = name.ends_with(".pdf") || name.ends_with(".md");
        if reader || r["revision"] != 0 {
            url.push_str(&format!("&revision={}", r["revision"]));
        }
        if reader {
            url.push_str("&read=1");
        }
        let location = records::citation(&name, r);
        citations.push(
            json!({"resultIndex":i,"location":location,"markdown":format!("[{location}]({url})")}),
        );
        r["previewUrl"] = json!(url);
        r["downloadUrl"] = json!(format!("{}/api/files/{id}",cloud_auth::origin()));
        let unit = if matches!(r["unit"].as_str(), Some("page" | "chapter")) {
            "start"
        } else {
            "segment"
        };
        let key = (
            id,
            r["revision"].to_string(),
            r["unit"].to_string(),
            r[unit].to_string(),
        );
        let slot = *index.entry(key).or_insert_with(|| {
            groups.push(vec![]);
            groups.len() - 1
        });
        groups[slot].push(i);
    }
    let mut result = json!({"results":rows,"groups":groups});
    if ai {
        result["citations"] = json!(citations);
        result["nextAction"]=json!("Use this evidence now if it covers the question. Check all returned passages before requesting only genuinely missing or conflicting facts. Use citations[].markdown or the exact cell link. Never use segment or resultIndex as a page.");
    }
    Ok(result)
}
