use crate::cloud_auth::{bad, bytes, denied, open, seal, string, upstream};
use crate::*;
use axum::extract::MatchedPath;
use url::Url;

pub fn allowed(v: &str, kind: &str) -> Result<String> {
    let url = Url::parse(v).map_err(|_| bad())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(bad());
    }
    let origin = url.origin().ascii_serialization();
    if !origins(kind).contains(&origin) {
        return Err(denied());
    }
    Ok(origin)
}
pub fn origins(kind: &str) -> Vec<String> {
    env::var(format!("CIBO_{kind}_ORIGINS"))
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}
pub fn git_base(origin: &str) -> Result<String> {
    if origin == "https://gitlab.example.invalid" {
        if let Some(port) = env::var("CIBO_GITLAB_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|p| *p > 0)
        {
            return Ok(format!("http://127.0.0.1:{port}/api/v4/"));
        }
    }
    Ok(format!("{}/api/v4/", allowed(origin, "GITLAB")?))
}
pub fn git_aad(uid: Uuid, id: Uuid, origin: &str, user: i64) -> String {
    json!(["gitlab", uid, id, origin, user.to_string()]).to_string()
}
async fn api(
    app: &Server,
    origin: &str,
    token: &str,
    path: &str,
    params: &[(&str, String)],
) -> Result<(Value, Option<u64>)> {
    let mut b = app
        .http
        .get(format!("{}{path}", git_base(origin)?))
        .query(params)
        .timeout(Duration::from_secs(10));
    if !token.is_empty() {
        b = b.header("PRIVATE-TOKEN", token)
    }
    let r = b.send().await?;
    if token.is_empty() && r.status() == Code::UNAUTHORIZED {
        return Ok((Value::Null, None));
    }
    let next = header(r.headers(), "x-next-page").map(|n| n.parse().unwrap_or(0));
    Ok((
        serde_json::from_slice(&bytes(r, 2 * 1024 * 1024).await?).map_err(|_| upstream())?,
        next,
    ))
}
fn number(v: &Value) -> Result<i64> {
    v.as_i64().filter(|n| *n > 0).ok_or_else(bad)
}
async fn git(
    State(app): State<App>,
    h: HeaderMap,
    path: MatchedPath,
    Json(q): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if !web::configured() || env::var("CIBO_STORAGE_BINDING_MODE").as_deref() == Ok("recovery") {
        return Err(denied());
    }
    match path.as_str() {
        "/api/gitlab/probe" | "/api/gitlab/connections" => {
            let origin = allowed(q["origin"].as_str().ok_or_else(bad)?, "GITLAB")?;
            if path.as_str().ends_with("/probe") {
                api(&app, &origin, "", "user", &[]).await?;
                return Ok(Json(json!({"reachable":true})));
            }
            let token = q["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| (8..=512).contains(&s.len()) && s.bytes().all(|v| v.is_ascii_graphic()))
                .ok_or_else(bad)?;
            let who = api(&app, &origin, token, "user", &[]).await?.0;
            let user = number(&who["id"])?;
            let username = string(&who["username"])?;
            let info = api(&app, &origin, token, "personal_access_tokens/self", &[])
                .await?
                .0;
            let scopes = info["scopes"].as_array().ok_or_else(denied)?;
            if !scopes.contains(&json!("read_api"))
                || scopes.iter().any(|s| {
                    !matches!(
                        s.as_str(),
                        Some("read_api" | "read_user" | "read_repository")
                    )
                })
            {
                return Err(denied());
            }
            sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_idntfr=$1 FOR UPDATE")
                .bind(a.uid)
                .fetch_one(&mut *a.tx)
                .await?;
            let id: Uuid = sqlx::query_scalar(
                "SELECT id FROM gitlab_connection WHERE account_id=$1 AND origin=$2 AND user_id=$3",
            )
            .bind(a.uid)
            .bind(&origin)
            .bind(user)
            .fetch_optional(&mut *a.tx)
            .await?
            .unwrap_or_else(Uuid::new_v4);
            let encrypted = seal(&git_aad(a.uid, id, &origin, user), token)?;
            sqlx::query("INSERT INTO gitlab_connection(id,account_id,origin,user_id,username,sealed_token) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET username=excluded.username,sealed_token=excluded.sealed_token WHERE gitlab_connection.account_id=excluded.account_id").bind(id).bind(a.uid).bind(&origin).bind(user).bind(username).bind(encrypted).execute(&mut *a.tx).await?;
            a.tx.commit().await?;
            Ok(Json(json!({"id":id,"username":username,"origin":origin})))
        }
        _ => {
            let id = records::id(&q["connectionId"])?;
            let (origin,user,sealed):(String,i64,String)=sqlx::query_as("SELECT origin,user_id,sealed_token FROM gitlab_connection WHERE id=$1 AND account_id=$2 FOR SHARE").bind(id).bind(a.uid).fetch_one(&mut *a.tx).await?;
            let token = open(&git_aad(a.uid, id, &origin, user), &sealed)?;
            if path.as_str().ends_with("/discover") {
                let groups = q["groups"] == true;
                let group = q.get("groupId").map(number).transpose()?;
                let page = q.get("page").map(number).transpose()?.unwrap_or(1);
                let mut params = vec![("page", page.to_string()), ("per_page", "20".into())];
                if let Some(s) = q["query"].as_str() {
                    params.push(("search", s.into()))
                }
                if !groups {
                    params.push(("simple", "true".into()))
                }
                let ep = if groups {
                    "groups".into()
                } else if let Some(g) = group {
                    params.push(("include_subgroups", "true".into()));
                    format!("groups/{g}/projects")
                } else {
                    params.push(("membership", "true".into()));
                    "projects".into()
                };
                let (data, next) = api(&app, &origin, &token, &ep, &params).await?;
                let rows = data
                    .as_array()
                    .filter(|v| v.len() <= 20)
                    .ok_or_else(upstream)?;
                let mut items = Vec::new();
                for row in rows {
                    let mut v = json!({"id":number(&row["id"])?});
                    let key = if groups {
                        "full_path"
                    } else {
                        "path_with_namespace"
                    };
                    v[key] = json!(string(&row[key])?);
                    if !groups && row.get("default_branch").is_some() {
                        v["default_branch"] = row["default_branch"].clone()
                    }
                    items.push(v)
                }
                return Ok(Json(
                    json!({"items":items,"nextPage":next.or_else(||(rows.len()==20).then_some(page as u64+1)).filter(|n|*n>0)}),
                ));
            }
            let project = number(&q["projectId"])?;
            let row = api(&app, &origin, &token, &format!("projects/{project}"), &[])
                .await?
                .0;
            if row["id"] != project {
                return Err(upstream());
            }
            let personal = q["personal"] == true;
            let conflict = if personal {
                "(connection_id,project_id) WHERE space_id IS NULL"
            } else {
                "(connection_id,space_id,project_id)"
            };
            let binding:Uuid=sqlx::query_scalar(&format!("INSERT INTO gitlab_project(connection_id,space_id,project_id,project_path) VALUES($1,$2,$3,$4) ON CONFLICT {conflict} DO UPDATE SET project_path=excluded.project_path RETURNING id")).bind(id).bind((!personal).then_some(a.space)).bind(project).bind(string(&row["path_with_namespace"])?).fetch_one(&mut *a.tx).await?;
            a.tx.commit().await?;
            Ok(Json(json!({"id":binding})))
        }
    }
}
async fn configure(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(q): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let labels = q["labels"]
        .as_array()
        .filter(|v| v.len() <= 30)
        .ok_or_else(bad)?;
    let mut ids = labels.iter().map(records::id).collect::<Result<Vec<_>>>()?;
    ids.sort();
    ids.dedup();
    let team:Option<i32>=sqlx::query_scalar("UPDATE gitlab_project p SET review_enabled=$3 FROM gitlab_connection c WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.id=p.connection_id AND c.account_id=$4 RETURNING p.space_id").bind(id).bind(a.space).bind(q["reviewEnabled"].as_bool().ok_or_else(bad)?).bind(a.uid).fetch_one(&mut *a.tx).await?;
    if team.is_none() && !ids.is_empty() {
        return Err(bad());
    }
    sqlx::query("DELETE FROM gitlab_project_label WHERE project=$1")
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    let n=sqlx::query("INSERT INTO gitlab_project_label(space_id,project,label) SELECT space_id,$1,id FROM drive_label WHERE space_id=$2 AND id=ANY($3::uuid[])").bind(id).bind(a.space).bind(&ids).execute(&mut *a.tx).await?.rows_affected();
    if n != ids.len() as u64 {
        return Err(bad());
    }
    a.tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/gitlab/probe", post(git))
        .route("/api/gitlab/connections", post(git))
        .route("/api/gitlab/discover", post(git))
        .route("/api/gitlab/projects", post(git))
        .route("/api/gitlab/projects/{id}", axum::routing::put(configure))
}
