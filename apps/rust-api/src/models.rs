// Model configuration and verified connections. Test processes can only contact loopback.
use super::*;
use cloud_auth::{bad, open, seal};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/models", get(list))
        .route("/api/admin/models/{kind}", post(save))
        .route("/api/admin/embedding-key", get(legacy).post(set_key))
}
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn setting(key: &str, fallback: &str) -> String {
    env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.into())
}
fn endpoint(kind: &str) -> Result<reqwest::Url> {
    let url = match kind {
        "embedding" => setting("CIBO_EMBED_URL", "https://api.openai.com/v1/embeddings"),
        "inference" => setting(
            "CIBO_TOPIC_URL",
            "https://api.openai.com/v1/chat/completions",
        ),
        _ => return Err(bad()),
    };
    let url = reqwest::Url::parse(&url).map_err(|_| conflict())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https"
            || url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))
    {
        return Err(conflict());
    }
    Ok(url)
}
fn dim() -> Result<i32> {
    setting("CIBO_EMBED_DIMENSIONS", "1536")
        .parse()
        .map_err(|_| conflict())
}
fn legacy_context() -> Result<String> {
    Ok(json!([
        "embedding",
        endpoint("embedding")?.as_str(),
        env::var("CIBO_EMBED_MODEL").ok(),
        dim()?
    ])
    .to_string())
}
async fn stored(tx: &mut Tx) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT sealed_key FROM embedding_secret WHERE singleton AND model=$1")
            .bind(legacy_context()?)
            .fetch_optional(&mut **tx)
            .await?,
    )
}
async fn legacy(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, true).await?;
    let model = env::var("CIBO_EMBED_MODEL").ok();
    let dimensions = dim()?;
    let editable = model.as_deref() == Some("text-embedding-3-small") && dimensions == 1536;
    let configured =
        stored(&mut a.tx).await?.is_some() || !setting("CIBO_EMBED_API_KEY", "").is_empty();
    Ok(Json(json!({
        "provider":endpoint("embedding")?.host_str(),"model":model,
        "configured":configured,"editable":editable,"dimensions":dimensions
    })))
}
fn rate(name: &str) -> Option<f64> {
    env::var(name)
        .ok()?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
}
pub(crate) struct Profile {
    pub(crate) public: Value,
    pub(crate) key: String,
    sealed: Option<String>,
    pub(crate) url: reqwest::Url,
}
fn context(kind: &str, url: &reqwest::Url) -> String {
    json!(["model-setting", kind, url.as_str()]).to_string()
}
pub(crate) async fn profile(tx: &mut Tx, kind: &str) -> Result<Profile> {
    let url = endpoint(kind)?;
    let embed = kind == "embedding";
    let row: Option<Value> =
        sqlx::query_scalar("SELECT to_jsonb(m) FROM model_setting m WHERE kind=$1")
            .bind(kind)
            .fetch_optional(&mut **tx)
            .await?;
    let row = row.unwrap_or(Value::Null);
    if !row.is_null() && row["endpoint"] != url.as_str() {
        return Err(conflict());
    }
    let model = row["model"].as_str().map(str::to_owned).unwrap_or_else(|| {
        setting(
            if embed {
                "CIBO_EMBED_MODEL"
            } else {
                "CIBO_TOPIC_MODEL"
            },
            "",
        )
    });
    let sealed = row["sealed_key"].as_str().map(str::to_owned);
    let key = if let Some(s) = &sealed {
        open(&context(kind, &url), s)?
    } else if embed {
        match stored(tx).await? {
            Some(s) => open(&legacy_context()?, &s)?,
            None => setting("CIBO_EMBED_API_KEY", ""),
        }
    } else {
        setting("CIBO_TOPIC_API_KEY", "")
    };
    let enabled = row["enabled"].as_bool().unwrap_or_else(|| {
        !model.is_empty() && (embed || !setting("CIBO_TOPIC_URL", "").is_empty())
    });
    let input = if !row.is_null() {
        row["input_rate"].as_f64()
    } else if embed {
        rate("CIBO_EMBED_USD_PER_MILLION")
    } else {
        rate("CIBO_TOPIC_INPUT_USD_PER_MILLION")
    };
    let output = if embed {
        None
    } else if row.is_null() {
        rate("CIBO_TOPIC_OUTPUT_USD_PER_MILLION")
    } else {
        row["output_rate"].as_f64()
    };
    let dimensions = if embed {
        row["dimensions"].as_i64().unwrap_or(dim()? as i64)
    } else {
        0
    };
    let provider = url
        .as_str()
        .split_once("://")
        .ok_or_else(conflict)?
        .1
        .split('/')
        .next();
    let public = json!({
        "revision":row["revision"].as_i64().unwrap_or(0),"model":model,"enabled":enabled,
        "provider":provider,"configured":!key.is_empty(),"dimensions":dimensions,
        "inputRate":input,"outputRate":output
    });
    Ok(Profile {
        public,
        key,
        sealed,
        url,
    })
}
async fn list(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, true).await?;
    let embedding = profile(&mut a.tx, "embedding").await?.public;
    let inference = profile(&mut a.tx, "inference").await?.public;
    let isbn: bool = sqlx::query_scalar("SELECT enabled FROM catalog_isbn_setting WHERE singleton")
        .fetch_one(&mut *a.tx)
        .await?;
    Ok(Json(
        json!({"embedding":embedding,"inference":inference,"isbnEnrichment":isbn}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    enabled: bool,
    revision: i32,
    model: String,
    dimensions: i32,
    input_rate: Option<f64>,
    output_rate: Option<f64>,
    #[serde(default)]
    key: String,
    #[serde(default)]
    confirm_reindex: bool,
}
async fn verify(app: &Server, url: &reqwest::Url, model: &str, dim: i32, key: &str) -> Result<()> {
    let invalid = || Error(Code::UNPROCESSABLE_ENTITY);
    if !permitted(url) {
        return Err(invalid());
    }
    let mut payload = if dim > 0 {
        json!({"input":["Cibo Drive embedding connection test"],"model":model,"encoding_format":"float"})
    } else {
        json!({"model":model,"messages":[{"role":"user","content":"Connection test. Return a JSON object with an empty topics array."}]})
    };
    if dim > 0 && url.host_str() == Some("api.openai.com") && model.starts_with("text-embedding-3-")
    {
        payload["dimensions"] = json!(dim)
    }
    let mut req = app
        .http
        .post(url.clone())
        .timeout(Duration::from_secs(8))
        .json(&payload);
    if !key.is_empty() {
        req = req.bearer_auth(key);
    }
    let mut response = req.send().await.map_err(|_| invalid())?;
    if !response.status().is_success() {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid())? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    let result: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if dim > 0 {
        let v = &result["data"][0];
        if result["model"] != model
            || result["data"].as_array().map(Vec::len) != Some(1)
            || v["index"] != 0
            || !v["embedding"]
                .as_array()
                .is_some_and(|x| x.len() == dim as usize && x.iter().all(Value::is_number))
        {
            return Err(invalid());
        }
    } else {
        let text = result["choices"][0]["message"]["content"]
            .as_str()
            .ok_or_else(invalid)?;
        let parsed: Value = serde_json::from_str(text).map_err(|_| invalid())?;
        if !parsed["topics"].is_array() || !result["usage"]["total_tokens"].is_u64() {
            return Err(invalid());
        }
    }
    Ok(())
}
async fn set_key(State(app): State<App>, h: HeaderMap, Json(body): Json<Value>) -> Result<Code> {
    let mut a = management::member(&app, &h, true).await?;
    let key = body["key"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 2048)
        .ok_or_else(bad)?;
    let aad = legacy_context()?;
    let sealed = seal(&aad, key)?;
    let model = setting("CIBO_EMBED_MODEL", "");
    sqlx::query("LOCK TABLE model_setting IN SHARE ROW EXCLUSIVE MODE")
        .execute(&mut *a.tx)
        .await?;
    let managed: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT FROM model_setting WHERE kind='embedding')")
            .fetch_one(&mut *a.tx)
            .await?;
    if managed || model != "text-embedding-3-small" || dim()? != 1536 {
        return Err(conflict());
    }
    verify(&app, &endpoint("embedding")?, &model, 1536, key).await?;
    sqlx::query(
        "INSERT INTO embedding_secret(singleton,model,sealed_key) VALUES(true,$1,$2)
       ON CONFLICT(singleton) DO UPDATE SET model=EXCLUDED.model,sealed_key=EXCLUDED.sealed_key",
    )
    .bind(aad)
    .bind(sealed)
    .execute(&mut *a.tx)
    .await?;
    a.tx.commit().await?;
    reload(&app).await?;
    Ok(Code::NO_CONTENT)
}
async fn save(
    State(app): State<App>,
    h: HeaderMap,
    Path(kind): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, true).await?;
    if body.get("inputRate").is_none() || body.get("outputRate").is_none() {
        return Err(bad());
    }
    let mut v: Update = serde_json::from_value(body).map_err(|_| bad())?;
    v.key = v.key.trim().to_owned();
    v.model = v.model.trim().to_owned();
    if v.revision < 0
        || !(0..=8192).contains(&v.dimensions)
        || v.model.encode_utf16().count() > 200
        || v.model.chars().any(|c| c.is_whitespace() || c.is_control())
        || v.key.len() > 2048
        || !v.key.bytes().all(|c| c.is_ascii_graphic())
        || [v.input_rate, v.output_rate]
            .into_iter()
            .flatten()
            .any(|n| !(0.0..=1e6).contains(&n))
    {
        return Err(bad());
    }
    let old = profile(&mut a.tx, &kind).await?;
    if old.public["revision"] != v.revision {
        return Err(conflict());
    }
    if !v.enabled {
        v.key.clear();
        v.model = old.public["model"].as_str().unwrap_or("").into();
        v.dimensions = old.public["dimensions"].as_i64().unwrap_or(0) as i32;
        v.input_rate = old.public["inputRate"].as_f64();
        v.output_rate = old.public["outputRate"].as_f64();
    } else {
        if kind == "embedding"
            && !v.confirm_reindex
            && (old.public["model"] != v.model || old.public["dimensions"] != v.dimensions)
        {
            return Err(conflict());
        }
        if v.model.is_empty() || (kind == "embedding") != (v.dimensions > 0) {
            return Err(bad());
        }
        let key = if v.key.is_empty() { &old.key } else { &v.key };
        if key.is_empty() && old.url.host_str() == Some("api.openai.com") {
            return Err(bad());
        }
        verify(&app, &old.url, &v.model, v.dimensions, key).await?;
    }
    let sealed = if v.key.is_empty() {
        old.sealed
    } else {
        Some(seal(&context(&kind, &old.url), &v.key)?)
    };
    let saved = sqlx::query("INSERT INTO model_setting(kind,revision,endpoint,enabled,model,dimensions,input_rate,output_rate,sealed_key)
        VALUES($1,1,$2,$3,$4,$5,$6::float8,$7::float8,$8)
        ON CONFLICT(kind) DO UPDATE SET revision=model_setting.revision+1,enabled=EXCLUDED.enabled,model=EXCLUDED.model,
        dimensions=EXCLUDED.dimensions,input_rate=EXCLUDED.input_rate,output_rate=EXCLUDED.output_rate,sealed_key=EXCLUDED.sealed_key
        WHERE model_setting.revision=$9 AND model_setting.endpoint=EXCLUDED.endpoint")
        .bind(&kind).bind(old.url.as_str()).bind(v.enabled).bind(v.model).bind(v.dimensions)
        .bind(v.input_rate).bind(v.output_rate).bind(sealed).bind(v.revision)
        .execute(&mut *a.tx).await?;
    if saved.rows_affected() != 1 {
        return Err(conflict());
    }
    let result = profile(&mut a.tx, &kind).await?.public;
    a.tx.commit().await?;
    if kind == "embedding" {
        reload(&app).await?;
    }
    Ok(Json(result))
}

pub(crate) fn permitted(url: &reqwest::Url) -> bool {
    if env::var_os("CIBO_FIXTURE").is_some() {
        return url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
    }
    url.scheme() == "https"
}

pub async fn reload(app: &Server) -> Result<()> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = LOCK.lock().await;
    let mut tx = app.pool.begin().await?;
    let p = profile(&mut tx, "embedding").await?;
    tx.commit().await?;
    let model = p.public["model"].as_str().ok_or_else(bad)?;
    let n = p.public["dimensions"]
        .as_u64()
        .filter(|d| (1..=8192).contains(d))
        .ok_or_else(bad)?;
    let options = if p.public["enabled"] != true || model.is_empty() || !permitted(&p.url) {
        None
    } else {
        Some(rag::Embedding {
            model: model.into(),
            dimensions: n as usize,
            url: p.url,
            key: p.key,
        })
    };
    rag::configure(options);
    Ok(())
}
