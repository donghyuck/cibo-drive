use super::*;
use std::collections::HashMap;

pub struct Embedding {
    pub model: String,
    pub dimensions: usize,
    pub key: String,
    pub url: reqwest::Url,
}
impl Embedding {
    pub fn id(&self) -> String {
        format!("{}@{}", self.model, self.dimensions)
    }
}
static ACTIVE: std::sync::RwLock<Option<Arc<Embedding>>> = std::sync::RwLock::new(None);
pub fn configure(config: Option<Embedding>) {
    *ACTIVE.write().unwrap() = config.map(Arc::new);
}
pub fn init_fixture() {
    if let Some(port) = env::var("CIBO_EMBED_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p > 0)
    {
        configure(Some(Embedding {
            model: "fixture".into(),
            dimensions: 3,
            key: String::new(),
            url: reqwest::Url::parse(&format!("http://127.0.0.1:{port}/v1/embeddings")).unwrap(),
        }));
    }
}
pub fn enabled() -> bool {
    ACTIVE.read().unwrap().is_some()
}
pub fn current() -> Result<Arc<Embedding>> {
    ACTIVE
        .read()
        .unwrap()
        .clone()
        .ok_or(Error(Code::SERVICE_UNAVAILABLE))
}
pub fn model_id() -> String {
    current().map(|p| p.id()).unwrap_or_default()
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
    let profile = current()?;
    let mut out = batch(app, &profile, &[q]).await?;
    Ok(out.remove(0))
}

pub async fn batch(app: &Server, p: &Arc<Embedding>, inputs: &[&str]) -> Result<Vec<Vec<f32>>> {
    if inputs.is_empty() || inputs.len() > 8 {
        return Err(cloud_auth::bad());
    }
    let mut body = json!({"model":p.model,"input":inputs,"encoding_format":"float"});
    if p.url.host_str() == Some("api.openai.com") {
        if p.key.is_empty() {
            return Err(Error(Code::SERVICE_UNAVAILABLE));
        }
        if p.model.starts_with("text-embedding-3-") {
            body["dimensions"] = json!(p.dimensions)
        }
    }
    let mut request = app.http.post(p.url.clone()).json(&body);
    if !p.key.is_empty() {
        request = request.bearer_auth(&p.key);
    }
    let mut res = request.send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(b) = res.chunk().await? {
        if bytes.len() + b.len() > 262144 * inputs.len() {
            return Err(Error(Code::BAD_GATEWAY));
        }
        bytes.extend_from_slice(&b);
    }
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| Error(Code::BAD_GATEWAY))?;
    let invalid = || Error(Code::BAD_GATEWAY);
    let rows = v["data"].as_array().ok_or_else(invalid)?;
    if v["model"] != p.model || rows.len() != inputs.len() {
        return Err(invalid());
    }
    let mut output = vec![None; rows.len()];
    for row in rows {
        let n = row["index"]
            .as_u64()
            .filter(|n| *n < rows.len() as u64)
            .ok_or_else(invalid)? as usize;
        let vector: Vec<f32> =
            serde_json::from_value(row["embedding"].clone()).map_err(|_| invalid())?;
        if vector.len() != p.dimensions
            || vector.iter().any(|n| !n.is_finite())
            || vector.iter().all(|n| *n == 0.0)
            || output[n].is_some()
        {
            return Err(invalid());
        }
        output[n] = Some(vector);
    }
    if !Arc::ptr_eq(p, &current()?) {
        return Err(Error(Code::CONFLICT));
    }
    output.into_iter().map(|v| v.ok_or_else(invalid)).collect()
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
    bounded(app, a, args, ai, label, 6).await
}

pub(super) async fn outside(
    app: &Server,
    a: &mut Actor,
    question: &str,
    ids: &[Uuid],
) -> Result<Value> {
    bounded(
        app,
        a,
        &json!({"question":question,"limit":4,"candidateIds":ids}),
        true,
        None,
        50,
    )
    .await
}

async fn bounded(
    app: &Server,
    a: &mut Actor,
    args: &Value,
    ai: bool,
    label: Option<Uuid>,
    max_candidates: usize,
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
    let fields = evidence::fields(args)?;
    let candidates = args
        .get("candidateIds")
        .map(|v| {
            v.as_array()
                .filter(|list| list.len() <= max_candidates)
                .ok_or_else(bad)?
                .iter()
                .map(records::id)
                .collect::<Result<Vec<_>>>()
        })
        .transpose()?;
    let model = model_id();
    let vector = embedding(app, q).await?;
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(&mut *a.tx)
        .await?;
    let mut rows: Vec<Value> =
        sqlx::query_scalar(concat!(include_str!("tree.sql"), include_str!("rag.sql")))
            .bind(a.space)
            .bind(a.uid)
            .bind(ai)
            .bind(model)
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
            .bind(candidates)
            .fetch_all(&mut *a.tx)
            .await?;
    if rows.is_empty() {
        let mut empty = json!({"results":[]});
        if !fields.is_empty() {
            evidence::describe(&mut empty, &fields);
        }
        if fields.len() > 1 {
            empty["nextAction"] =
                json!("No evidence. Mark each requested condition 미확인 (unconfirmed).");
        }
        return Ok(empty);
    }
    let mut index = HashMap::new();
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut citations = vec![];
    for (i, r) in rows.iter_mut().enumerate() {
        let id = records::id(&r["fileId"])?;
        let name = r["name"].as_str().unwrap_or("").to_lowercase();
        let len = r["text"].as_str().unwrap_or("").chars().count();
        let mut url = format!(
            "{}/?file={id}&segment={}&offset={}&length={len}",
            cloud_auth::origin(),
            r["segment"],
            r["offset"]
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
        r["downloadUrl"] = json!(format!("{}/api/files/{id}", cloud_auth::origin()));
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
    if !fields.is_empty() {
        evidence::describe(&mut result, &fields);
    }
    if ai && fields.len() > 1 {
        result["nextAction"]=json!("Check documents[].conditionEvidence per file and revision. Each candidate is a literal lead only. Verify the claim, values and exceptions in results[resultIndex].text. Cite its exact citations[resultIndex].markdown beside that condition. Share a link only if its passage directly supports every grouped claim. Mark unsupported or conflicting conditions 미확인 (unconfirmed). Never infer absence.");
    }
    Ok(result)
}
