// Storage operations use the same credential envelope and database locks as Node.
use super::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, bytes, denied, open_json, seal_json, upstream};
use management::Account;
use rand::RngCore;
use std::collections::BTreeSet;
use url::Url;
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn invalid() -> Error {
    Error(Code::UNPROCESSABLE_ENTITY)
}
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
fn recovery() -> bool {
    env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery")
}
fn required(v: &Value, max: usize) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
        .ok_or_else(bad)
}
fn keys(v: &Value) -> Result<Value> {
    let id = required(&v["accessKeyId"], 512)?.trim();
    if id.is_empty() {
        return Err(bad());
    }
    Ok(json!({"accessKeyId":id,"secretAccessKey":required(&v["secretAccessKey"],2048)?}))
}
fn coords(v: &Value) -> Result<Value> {
    let region = required(&v["region"], 64)?.trim().to_ascii_lowercase();
    let host = match v["provider"].as_str() {
        Some("naver") => match region.as_str() {
            "kr-standard" => "kr.object.ncloudstorage.com",
            "us-standard" => "us.object.ncloudstorage.com",
            "sg-standard" => "sg.object.ncloudstorage.com",
            "jp-standard" => "jp.object.ncpstorage.com",
            "de-standard" => "de.object.ncloudstorage.com",
            _ => return Err(bad()),
        }
        .to_string(),
        Some("oci") => {
            let ns = required(&v["namespace"], 64)?.trim().to_ascii_lowercase();
            let slug = |s: &str| {
                !s.is_empty()
                    && s.bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            };
            if !slug(&ns)
                || !slug(&region)
                || !region.split_once('-').is_some_and(|(country, rest)| {
                    country.len() == 2
                        && country.bytes().all(|b| b.is_ascii_lowercase())
                        && rest.rsplit_once('-').is_some_and(|(name, n)| {
                            !name.is_empty()
                                && !n.is_empty()
                                && n.bytes().all(|b| b.is_ascii_digit())
                        })
                })
            {
                return Err(bad());
            }
            format!("{ns}.compat.objectstorage.{region}.oci.customer-oci.com")
        }
        _ => return Err(bad()),
    };
    Ok(json!({"region":region,"endpoint":format!("https://{host}"),"bucket":v["bucket"]}))
}
fn environment(id: i32) -> Option<Value> {
    let prefix = if id == 1 {
        "S3_".into()
    } else {
        format!("CIBO_STORAGE_{id}_S3_")
    };
    let get = |k: &str| {
        env::var(format!("{prefix}{k}"))
            .ok()
            .filter(|s| !s.is_empty())
    };
    Some(
        json!({"region":get("REGION").unwrap_or_else(||"us-east-1".into()),"endpoint":get("ENDPOINT")?,"bucket":get("BUCKET")?,"accessKeyId":get("ACCESS_KEY_ID"),"secretAccessKey":get("SECRET_ACCESS_KEY")}),
    )
}
fn aad(id: i32, c: &Value) -> String {
    json!(["storage", id, c["endpoint"], c["region"], c["bucket"]]).to_string()
}
pub struct Target {
    pub bucket: Bucket,
    pub credentials: Credentials,
}
fn target(c: &Value, k: &Value) -> Result<Target> {
    let endpoint = Url::parse(required(&c["endpoint"], 512)?).map_err(|_| bad())?;
    let name = required(&c["bucket"], 255)?;
    if !(endpoint.scheme() == "https"
        || endpoint.scheme() == "http"
            && endpoint.host_str() == Some("127.0.0.1")
            && env::var("CIBO_FIXTURE").as_deref() == Ok("isolated"))
        || endpoint.path() != "/"
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || endpoint.password().is_some()
        || !endpoint.username().is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        || !name.as_bytes()[0].is_ascii_alphanumeric()
    {
        return Err(bad());
    }
    Ok(Target {
        bucket: Bucket::new(
            endpoint,
            UrlStyle::Path,
            name.to_owned(),
            required(&c["region"], 64)?.to_owned(),
        )
        .map_err(|_| bad())?,
        credentials: Credentials::new(
            required(&k["accessKeyId"], 512)?.to_owned(),
            required(&k["secretAccessKey"], 2048)?.to_owned(),
        ),
    })
}
pub(super) fn from_row(id: i32, row: &Value) -> Result<Target> {
    if !recovery() {
        if let Some(sealed) = row["sealed_credentials"].as_str() {
            return target(row, &open_json(&aad(id, row), sealed)?);
        }
    }
    let c = environment(id).ok_or_else(conflict)?;
    target(&c, &c)
}
pub async fn primary(pool: &PgPool) -> Result<Target> {
    let row: Value =
        sqlx::query_scalar("SELECT to_jsonb(s) FROM object_storage s WHERE storage_id=1")
            .fetch_one(pool)
            .await?;
    from_row(1, &row)
}
// A non-default storage never falls back to the primary credentials. Reads on a
// transaction use its own connection so concurrent uploads cannot starve the pool.
pub async fn route(app: &Server, a: &mut Actor, id: i32) -> Result<Arc<Target>> {
    if id == 1 {
        return Ok(app.primary.clone());
    }
    let row:Value=sqlx::query_scalar("SELECT to_jsonb(s) FROM object_storage s WHERE storage_id=$1 AND owner_space_idntfr=$2 AND connection_state='active' FOR SHARE")
        .bind(id).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(conflict)?;
    Ok(Arc::new(from_row(id, &row)?))
}
pub async fn resolve(app: &Server, id: i32) -> Result<Arc<Target>> {
    if id == 1 {
        return Ok(app.primary.clone());
    }
    let row:Value=sqlx::query_scalar("SELECT to_jsonb(s) FROM object_storage s WHERE storage_id=$1 AND (storage_id=1 OR connection_state='active')").bind(id).fetch_one(&app.pool).await?;
    Ok(Arc::new(from_row(id, &row)?))
}
async fn probe(app: &Server, t: &Target) -> Result<()> {
    let ttl = Duration::from_secs(60);
    let c = Some(&t.credentials);
    let b = &t.bucket;
    let wait = Duration::from_secs(8);
    app.http
        .head(b.head_bucket(c).sign(ttl))
        .timeout(wait)
        .send()
        .await?
        .error_for_status()?;
    let key = Uuid::new_v4().to_string();
    let mut data = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut data);
    let put = app
        .http
        .put(b.put_object(c, &key).sign(ttl))
        .timeout(wait)
        .body(data.to_vec())
        .send()
        .await?
        .error_for_status()?;
    let check = async {
        let r = app
            .http
            .get(b.get_object(c, &key).sign(ttl))
            .timeout(wait)
            .header("range", "bytes=0-7")
            .send()
            .await?;
        if r.status() != Code::PARTIAL_CONTENT || bytes(r, 8).await? != data[..8] {
            return Err(invalid());
        }
        Ok(())
    }
    .await;
    let mut remove = b.delete_object(c, &key);
    if let Some(version) = header(put.headers(), "x-amz-version-id") {
        remove.query_mut().insert("versionId", version);
    }
    app.http
        .delete(remove.sign(ttl))
        .timeout(wait)
        .send()
        .await?
        .error_for_status()?;
    check
}
async fn authorize(
    app: &Server,
    h: &HeaderMap,
    route: &str,
) -> Result<(Account, Option<i32>, bool)> {
    let team = route.starts_with("/api/team/");
    let mut a = management::member(app, h, !team).await?;
    let service =
        sqlx::query_scalar::<_, bool>("SELECT role_cd='admin' FROM user_acnt WHERE acnt_idntfr=$1")
            .bind(a.uid)
            .fetch_one(&mut *a.tx)
            .await?;
    let scope = if team {
        let space = a.space.ok_or_else(denied)?;
        sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND team_role_cd='admin' FOR SHARE").bind(a.uid).bind(space).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
        Some(space)
    } else {
        None
    };
    Ok((a, scope, service))
}
async fn atlas_row(a: &mut Account, scope: Option<i32>, edit: bool) -> Result<Option<Value>> {
    let suffix = if edit {
        " FOR UPDATE OF d FOR SHARE OF s"
    } else {
        ""
    };
    Ok(sqlx::query_scalar(&format!("SELECT jsonb_build_object('id',d.id,'name',d.display_name,'provider','naver','atlas',true,'prefix',d.prefix,'principal',d.principal,'source',s.display_name,'writesPaused',s.writes_paused,'state','active','region',NULL,'bucket',NULL,'configurationSource','database','canImportEnvironment',false) FROM reviewer_drive d JOIN object_storage s USING(storage_id) WHERE s.storage_id=2 AND s.provider='naver' AND s.connection_state='active' AND d.principal='atlas-review' AND d.prefix='reviewer/atlas/' AND ($1::integer IS NULL OR s.owner_space_idntfr=$1){suffix}")).bind(scope).fetch_optional(&mut *a.tx).await?)
}
async fn list(State(app): State<App>, h: HeaderMap, path: MatchedPath) -> Result<Json<Vec<Value>>> {
    let (mut a, scope, service) = authorize(&app, &h, path.as_str()).await?;
    let mut rows:Vec<Value>=sqlx::query_scalar(r#"SELECT jsonb_build_object('id',storage_id,'name',display_name,'provider',provider,'region',region,'bucket',bucket,'ownerSpaceId',owner_space_idntfr,'state',connection_state,'testedAt',to_char(tested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'writesPaused',writes_paused,'managed',sealed_credentials IS NOT NULL) FROM object_storage WHERE ($1::integer IS NULL OR (owner_space_idntfr=$1 AND team_managed)) ORDER BY storage_id"#).bind(scope).fetch_all(&mut *a.tx).await?;
    for row in &mut rows {
        let id = row["id"].as_i64().ok_or_else(upstream)? as i32;
        let managed = row.as_object_mut().unwrap().remove("managed") == Some(json!(true));
        let env = environment(id).unwrap_or(Value::Null);
        if row["provider"].is_null() && id == 1 {
            row["provider"] = json!("oci")
        }
        for key in ["bucket", "region"] {
            if recovery() || row[key].is_null() {
                row[key] = env[key].clone()
            }
        }
        row["configurationSource"] = json!(if recovery() {
            "recovery"
        } else if managed {
            "database"
        } else {
            "environment"
        });
        row["canImportEnvironment"] = json!(
            scope.is_none()
                && id == 1
                && row["provider"] == "oci"
                && !managed
                && !recovery()
                && !env.is_null()
        );
    }
    if service && !recovery() {
        if let Some(atlas) = atlas_row(&mut a, scope, false).await? {
            rows.push(atlas)
        }
    }
    Ok(Json(rows))
}
async fn unique(a: &mut Account, space: i32, id: i32, v: &Value) -> Result<String> {
    let name = required(&v["displayName"], 400)?.trim();
    if name.is_empty()
        || name.encode_utf16().count() > 100
        || matches!(name, "." | "..")
        || name.contains(['/', '\\'])
    {
        return Err(bad());
    }
    if sqlx::query("SELECT storage_id FROM object_storage WHERE storage_id<>$1 AND owner_space_idntfr=$2 AND lower(normalize(display_name,NFC))=lower(normalize($3::text,NFC))").bind(id).bind(space).bind(name).fetch_optional(&mut *a.tx).await?.is_some(){return Err(conflict())}
    Ok(name.into())
}
async fn register(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Json(v): Json<Value>,
) -> Result<Response> {
    let (mut a, scope, _) = authorize(&app, &h, path.as_str()).await?;
    if recovery() {
        return Err(conflict());
    }
    let c = coords(&v)?;
    let k = keys(&v)?;
    let t = target(&c, &k)?;
    let space = scope.unwrap_or(1);
    if !web::configured() {
        return Err(Error(Code::SERVICE_UNAVAILABLE));
    }
    sqlx::query("SELECT pg_advisory_xact_lock(73041,30)")
        .execute(&mut *a.tx)
        .await?;
    let name = unique(&mut a, space, 0, &v).await?;
    let physical = |r: &Value| {
        format!(
            "{}/{}",
            r["endpoint"]
                .as_str()
                .unwrap_or("")
                .trim_end_matches('/')
                .replace(".oci.customer-oci.com", ".oraclecloud.com"),
            r["bucket"]
        )
    };
    let existing:Vec<(i32,Value)>=sqlx::query_as("SELECT storage_id,jsonb_build_object('endpoint',endpoint,'bucket',bucket) FROM object_storage").fetch_all(&mut *a.tx).await?;
    for (id, r) in existing {
        let other = if r["endpoint"].is_null() {
            environment(id).unwrap_or(Value::Null)
        } else {
            r
        };
        if physical(&other) == physical(&c) {
            return Err(conflict());
        }
    }
    if scope.is_some() {
        probe(&app, &t).await.map_err(|_| invalid())?
    }
    let id:i32=sqlx::query_scalar("INSERT INTO object_storage(display_name,provider,region,endpoint,bucket,connection_state,owner_space_idntfr,team_managed) VALUES($1,$2,$3,$4,$5,'registered',$6,$7) RETURNING storage_id").bind(name).bind(v["provider"].as_str()).bind(c["region"].as_str()).bind(c["endpoint"].as_str()).bind(c["bucket"].as_str()).bind(space).bind(scope.is_some()).fetch_one(&mut *a.tx).await?;
    sqlx::query("UPDATE object_storage SET sealed_credentials=$2 WHERE storage_id=$1")
        .bind(id)
        .bind(seal_json(&aad(id, &c), &k)?)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok((Code::CREATED, Json(json!({"id":id}))).into_response())
}
async fn change(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Path(id): Path<i32>,
    data: axum::body::Bytes,
) -> Result<Response> {
    let (mut a, scope, _) = authorize(&app, &h, path.as_str()).await?;
    if recovery() {
        return Err(conflict());
    }
    let action = path.as_str().rsplit('/').next().unwrap();
    if action == "import-environment" && scope.is_some() {
        return Err(denied());
    }
    let v: Value = if data.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&data).map_err(|_| bad())?
    };
    if action == "name" {
        sqlx::query("SELECT pg_advisory_xact_lock(73041,30)")
            .execute(&mut *a.tx)
            .await?;
    }
    let row:Value=sqlx::query_scalar("SELECT to_jsonb(s) FROM object_storage s WHERE storage_id=$1 AND ($2::int IS NULL OR(owner_space_idntfr=$2 AND team_managed)) FOR UPDATE").bind(id).bind(scope).fetch_optional(&mut *a.tx).await?.ok_or_else(missing)?;
    let owner = row["owner_space_idntfr"].as_i64().ok_or_else(conflict)? as i32;
    let active = id == 1 || row["connection_state"] == "active";
    let mut result = json!({"id":id});
    match action {
        "name" => {
            let name = unique(&mut a, owner, id, &v).await?;
            sqlx::query("UPDATE object_storage SET display_name=$2 WHERE storage_id=$1")
                .bind(id)
                .bind(&name)
                .execute(&mut *a.tx)
                .await?;
            sqlx::query("UPDATE doc_artcl SET artcl_nm=$2 WHERE storage_id=$1 AND up_artcl_idntfr IS NULL AND doc_space_idntfr=$3").bind(id).bind(&name).bind(owner).execute(&mut *a.tx).await?;
            result["name"] = json!(name);
        }
        "write-state" => {
            let paused = v["paused"].as_bool().ok_or_else(bad)?;
            if !active {
                return Err(missing());
            }
            sqlx::query("UPDATE object_storage SET writes_paused=$2,write_generation=write_generation+CASE WHEN writes_paused<>$2 THEN 1 ELSE 0 END WHERE storage_id=$1").bind(id).bind(paused).execute(&mut *a.tx).await?;
            a.tx.commit().await?;
            return Ok(Code::NO_CONTENT.into_response());
        }
        "activate" => {
            if !active {
                if row["connection_state"] != "verified" {
                    return Err(conflict());
                }
                sqlx::query(
                    "INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES($1,$2,$3)",
                )
                .bind(owner)
                .bind(id)
                .bind(row["display_name"].as_str())
                .execute(&mut *a.tx)
                .await?;
                sqlx::query(
                    "UPDATE object_storage SET connection_state='active' WHERE storage_id=$1",
                )
                .bind(id)
                .execute(&mut *a.tx)
                .await?;
            }
        }
        "credentials" | "import-environment" | "test" => {
            if action == "test" {
                let ok = match from_row(id, &row) {
                    Ok(t) => probe(&app, &t).await.is_ok(),
                    Err(_) => false,
                };
                if !ok {
                    sqlx::query("UPDATE object_storage SET tested_at=NULL,connection_state=CASE WHEN connection_state='verified' THEN 'registered' ELSE connection_state END WHERE storage_id=$1").bind(id).execute(&mut *a.tx).await?;
                    a.tx.commit().await?;
                    return Err(invalid());
                }
            } else {
                let import = action == "import-environment";
                if import {
                    if id != 1 || !(row["provider"].is_null() || row["provider"] == "oci") {
                        return Err(conflict());
                    }
                    if !row["sealed_credentials"].is_null() {
                        return Ok(Json(result).into_response());
                    }
                }
                if !web::configured() {
                    return Err(Error(Code::SERVICE_UNAVAILABLE));
                }
                let coord = if import || row["endpoint"].is_null() {
                    environment(id).ok_or_else(conflict)?
                } else {
                    row
                };
                let k = if import {
                    keys(&coord).map_err(|_| conflict())?
                } else {
                    keys(&v)?
                };
                probe(&app, &target(&coord, &k)?)
                    .await
                    .map_err(|_| invalid())?;
                sqlx::query("UPDATE object_storage SET sealed_credentials=$2,endpoint=$3,bucket=$4,region=$5 WHERE storage_id=$1").bind(id).bind(seal_json(&aad(id,&coord),&k)?).bind(coord["endpoint"].as_str()).bind(coord["bucket"].as_str()).bind(coord["region"].as_str()).execute(&mut *a.tx).await?;
            }
            sqlx::query("UPDATE object_storage SET tested_at=now(),connection_state=CASE WHEN connection_state IN ('registered','environment') AND storage_id<>1 THEN 'verified' ELSE connection_state END WHERE storage_id=$1").bind(id).execute(&mut *a.tx).await?;
        }
        _ => return Err(missing()),
    }
    a.tx.commit().await?;
    Ok(Json(result).into_response())
}
pub fn valid_item(v: &Value) -> bool {
    v.as_object().is_some_and(|o| o.len() == 3)
        && v["id"].as_str().is_some_and(|s| Uuid::parse_str(s).is_ok())
        && v["name"].as_str().is_some_and(|s| {
            s.to_ascii_lowercase()
                .strip_suffix(".txt")
                .is_some_and(|s| {
                    (1..=90).contains(&s.chars().count())
                        && s.chars()
                            .all(|c| c.is_alphanumeric() || "_ ().-".contains(c))
                })
        })
        && v["text"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0') && s.len() <= 16384)
}
async fn atlas(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    data: axum::body::Bytes,
) -> Result<Json<Vec<Value>>> {
    let (mut a, scope, service) = authorize(&app, &h, path.as_str()).await?;
    if !service {
        return Err(denied());
    }
    let edit = !path.as_str().ends_with("/atlas");
    let row = atlas_row(&mut a, scope, edit).await?.ok_or_else(missing)?;
    if recovery() || edit && row["writesPaused"] == true {
        return Err(conflict());
    }
    let id = Uuid::parse_str(row["id"].as_str().ok_or_else(conflict)?).map_err(|_| conflict())?;
    let key = format!("reviewer/atlas/shared/{id}/documents.bin");
    let raw: Value =
        sqlx::query_scalar("SELECT to_jsonb(s) FROM object_storage s WHERE storage_id=2")
            .fetch_one(&mut *a.tx)
            .await?;
    let t = from_row(2, &raw)?;
    let ttl = Duration::from_secs(60);
    let read = || read_library(&app, &t, &key, ttl);
    let unavailable = || Error(Code::SERVICE_UNAVAILABLE);
    let mut files = read().await.map_err(|_| unavailable())?.unwrap_or_default();
    if edit {
        let v: Value = serde_json::from_slice(&data).map_err(|_| bad())?;
        if path.as_str().ends_with("/add") {
            let item = json!({"id":Uuid::new_v4(),"text":v["text"],"name":v["name"]});
            if !valid_item(&item)
                || v.as_object()
                    .unwrap()
                    .keys()
                    .any(|k| !matches!(k.as_str(), "id" | "text" | "name"))
            {
                return Err(bad());
            }
            if files.len() >= 10 || files.iter().any(|f| f["name"] == item["name"]) {
                return Err(conflict());
            }
            files.push(item);
        } else {
            Uuid::parse_str(v["id"].as_str().ok_or_else(bad)?).map_err(|_| bad())?;
            let i = files
                .iter()
                .position(|f| f["id"] == v["id"])
                .ok_or_else(missing)?;
            files.remove(i);
        }
        let body = cloud_auth::seal(&key, &json!(files).to_string())?;
        app.http
            .put(t.bucket.put_object(Some(&t.credentials), &key).sign(ttl))
            .timeout(Duration::from_secs(8))
            .header("content-type", "application/octet-stream")
            .body(body)
            .send()
            .await?
            .error_for_status()?;
        if read().await?.as_ref() != Some(&files) {
            return Err(unavailable());
        }
    }
    a.tx.commit().await?;
    Ok(Json(files))
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct BucketPage {
    buckets: Option<Names>,
    continuation_token: Option<String>,
}
#[derive(Deserialize)]
struct Names {
    #[serde(rename = "Bucket", default)]
    items: Vec<BucketName>,
}
#[derive(Deserialize)]
struct BucketName {
    #[serde(rename = "Name")]
    name: String,
}
// Account-level ListBuckets signs the provider root, not a bucket path.
async fn buckets(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let _ = authorize(&app, &h, path.as_str()).await?;
    if recovery() {
        return Err(conflict());
    }
    let c = coords(&v)?;
    let k = keys(&v)?;
    let endpoint = c["endpoint"].as_str().ok_or_else(bad)?;
    let host = endpoint.strip_prefix("https://").ok_or_else(bad)?;
    let region = c["region"].as_str().ok_or_else(bad)?;
    let access = k["accessKeyId"].as_str().ok_or_else(bad)?;
    let secret = k["secretAccessKey"].as_str().ok_or_else(bad)?;
    let ts: String = sqlx::query_scalar(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYYMMDD\"T\"HH24MISS\"Z\"')",
    )
    .fetch_one(&app.pool)
    .await?;
    let date = &ts[..8];
    let scope = format!("{date}/{region}/s3/aws4_request");
    let mut key = format!("AWS4{secret}").into_bytes();
    for part in [date, region, "s3", "aws4_request"] {
        key = mac(&key, part)
    }
    let empty = hash("");
    let headers = "host;x-amz-content-sha256;x-amz-date";
    timeout(Duration::from_secs(8),async{
 let mut query=String::new();
 let mut names=BTreeSet::new();
 for _ in 0..100{
 let canonical=format!("GET\n/\n{query}\nhost:{host}\nx-amz-content-sha256:{empty}\nx-amz-date:{ts}\n\n{headers}\n{empty}");
 let signature:String=mac(&key,&format!("AWS4-HMAC-SHA256\n{ts}\n{scope}\n{}",hash(&canonical))).iter().map(|b|format!("{b:02x}")).collect();
 let auth=format!("AWS4-HMAC-SHA256 Credential={access}/{scope}, SignedHeaders={headers}, Signature={signature}");
 let url=if query.is_empty(){format!("{endpoint}/")}else{format!("{endpoint}/?{query}")};
 let r=app.http.get(url).header("x-amz-date",&ts).header("x-amz-content-sha256",&empty).header("authorization",auth).send().await?.error_for_status()?;
 let page:BucketPage=quick_xml::de::from_reader(&bytes(r,4194304).await?[..]).map_err(|_|invalid())?;
 if let Some(b)=page.buckets{for item in b.items{if !item.name.is_empty(){names.insert(item.name);}}}
 let Some(token)=page.continuation_token.filter(|s|!s.is_empty())else{return Ok(Json(json!({"buckets":names})))};
 query="continuation-token=".into();
 for b in token.bytes(){if b.is_ascii_alphanumeric()||b"-_.~".contains(&b){query.push(b as char)}else{query.push_str(&format!("%{b:02X}"))}}
 }
 Err(invalid())
 }).await.map_err(|_|invalid())?.map_err(|_|invalid())
}
fn mac(k: &[u8], s: &str) -> Vec<u8> {
    use ring::hmac;
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, k), s.as_bytes())
        .as_ref()
        .to_vec()
}
pub fn reads() -> Router<App> {
    Router::new()
        .route("/api/admin/storage", get(list))
        .route("/api/team/storage", get(list))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/storage", get(list).post(register))
        .route("/api/admin/storage/buckets", post(buckets))
        .route("/api/admin/storage/atlas", get(atlas))
        .route("/api/admin/storage/atlas/add", post(atlas))
        .route("/api/admin/storage/atlas/remove", post(atlas))
        .route("/api/admin/storage/{id}/name", post(change))
        .route("/api/admin/storage/{id}/test", post(change))
        .route("/api/admin/storage/{id}/credentials", post(change))
        .route("/api/admin/storage/{id}/activate", post(change))
        .route("/api/admin/storage/{id}/import-environment", post(change))
        .route("/api/admin/storage/{id}/write-state", post(change))
        .route("/api/team/storage", get(list).post(register))
        .route("/api/team/storage/buckets", post(buckets))
        .route("/api/team/storage/atlas", get(atlas))
        .route("/api/team/storage/atlas/add", post(atlas))
        .route("/api/team/storage/atlas/remove", post(atlas))
        .route("/api/team/storage/{id}/name", post(change))
        .route("/api/team/storage/{id}/test", post(change))
        .route("/api/team/storage/{id}/credentials", post(change))
        .route("/api/team/storage/{id}/activate", post(change))
        .route("/api/team/storage/{id}/import-environment", post(change))
        .route("/api/team/storage/{id}/write-state", post(change))
}

async fn read_library(
    app: &Server,
    t: &Target,
    key: &str,
    ttl: Duration,
) -> Result<Option<Vec<Value>>> {
    let r = app
        .http
        .get(t.bucket.get_object(Some(&t.credentials), &key).sign(ttl))
        .timeout(Duration::from_secs(8))
        .send()
        .await?;
    if r.status() == Code::NOT_FOUND {
        return Ok::<_, Error>(None);
    }
    let body = bytes(r.error_for_status()?, 1600000).await?;
    let files: Vec<Value> = serde_json::from_str(&cloud_auth::open(
        &key,
        std::str::from_utf8(&body).map_err(|_| upstream())?,
    )?)
    .map_err(|_| upstream())?;
    if files.len() > 10 || !files.iter().all(valid_item) {
        return Err(upstream());
    }
    Ok(Some(files))
}

pub async fn reviewer_library(app: &Server) -> Result<Vec<Value>> {
    if recovery() {
        return Err(conflict());
    }
    if env::var_os("CIBO_FIXTURE").is_some() {
        return Ok(vec![]);
    }
    let row:Option<(Uuid,Value)>=sqlx::query_as("SELECT d.id,to_jsonb(s) FROM reviewer_drive d JOIN object_storage s USING(storage_id) WHERE s.storage_id=2 AND s.provider='naver' AND s.connection_state='active' AND d.principal='atlas-review' AND d.prefix='reviewer/atlas/'").fetch_optional(&app.pool).await?;
    let (id, raw) = row.ok_or_else(missing)?;
    let target = from_row(2, &raw)?;
    let key = format!("reviewer/atlas/shared/{id}/documents.bin");
    Ok(read_library(app, &target, &key, Duration::from_secs(60))
        .await?
        .unwrap_or_default())
}
