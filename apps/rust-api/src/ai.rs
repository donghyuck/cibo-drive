use super::*;
use cloud_auth::{bad, denied};
async fn role(a: &mut Actor) -> Result<String> {
    Ok(sqlx::query_scalar("SELECT team_role_cd FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active' FOR SHARE OF m,a").bind(a.uid).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?)
}
async fn jobs(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let admin = role(&mut a).await? == "admin";
    let jobs: Vec<Value> = sqlx::query_scalar(include_str!("ai-jobs.sql"))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .bind(admin)
        .fetch_all(&mut *a.tx)
        .await?;
    let holds: Vec<Value> = sqlx::query_scalar(include_str!("ai-holds.sql"))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .fetch_all(&mut *a.tx)
        .await?;
    let keep: Value = sqlx::query_scalar(
        "SELECT to_jsonb(history_count) FROM doc_space WHERE doc_space_idntfr=$1",
    )
    .bind(a.space)
    .fetch_one(&mut *a.tx)
    .await?;
    Ok(Json(
        json!({"jobs":jobs,"holds":holds,"keep":keep,"admin":admin}),
    ))
}
async fn retention(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let keep = v["keep"]
        .as_i64()
        .filter(|n| (1..=50).contains(n))
        .ok_or_else(bad)?;
    if role(&mut a).await? != "admin" {
        return Err(denied());
    }
    sqlx::query("UPDATE doc_space SET history_count=$2 WHERE doc_space_idntfr=$1")
        .bind(a.space)
        .bind(keep as i32)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    mode: String,
    create: bool,
    update: bool,
    delete: bool,
    manager_id: Option<Uuid>,
    version: Option<Uuid>,
    #[serde(default)]
    chatgpt_originals: bool,
}
async fn folder(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    method: axum::http::Method,
    body: axum::body::Bytes,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let save = method == axum::http::Method::POST;
    if save {
        sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
            .bind(a.space)
            .fetch_one(&mut *a.tx)
            .await?;
    }
    let role = role(&mut a).await?;
    let admin = role == "admin";
    let (ids, storage): (Vec<Uuid>, i32) = sqlx::query_as(concat!(
        include_str!("tree.sql"),
        "SELECT ids,storage_id FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(id)
    .fetch_one(&mut *a.tx)
    .await?;
    let mut rules:Vec<Value>=sqlx::query_scalar("SELECT to_jsonb(p) FROM ai_folder_policy p WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],folder_id)").bind(a.space).bind(&ids).fetch_all(&mut *a.tx).await?;
    let own = if rules.last().is_some_and(|p| p["folder_id"] == json!(id)) {
        rules.pop().unwrap()
    } else {
        Value::Null
    };
    let root = rules.iter().rev().find(|p| p["mode"] == "work");
    let blocked = rules.iter().any(|p| p["mode"] == "blocked");
    let delegated = role == "editor"
        && root.is_some_and(|p| p["manager_id"] == json!(a.uid))
        && (own.is_null() || own["delegated"] == true)
        && !blocked;
    let drive:Value=sqlx::query_scalar("SELECT jsonb_build_object('create',drive_root_allowed($1,$2,$3,'create'),'update',drive_root_allowed($1,$2,$3,'update'),'delete',drive_root_allowed($1,$2,$3,'delete'))").bind(a.uid).bind(a.space).bind(storage).fetch_one(&mut *a.tx).await?;
    let allowed = |op: &str| {
        drive[op] == true && !blocked && rules.iter().all(|p| p[format!("allow_{op}")] == true)
    };
    let manage = drive["update"] == true && (admin || delegated);
    if !save {
        let managers: Vec<Value> = if admin {
            sqlx::query_scalar("SELECT jsonb_build_object('id',a.acnt_idntfr,'email',a.user_eml_addr) FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.doc_space_idntfr=$1 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' ORDER BY a.user_eml_addr").bind(a.space).fetch_all(&mut *a.tx).await?
        } else {
            vec![]
        };
        return Ok(Json(
            json!({"admin":admin,"canManage":manage,"managers":managers,"blocked":blocked,"within":root.is_some(),"ceiling":{"create":allowed("create"),"update":allowed("update"),"delete":allowed("delete")},"policy":{"mode":own["mode"].as_str().unwrap_or("inherit"),"version":own["version"],"managerId":own["manager_id"],"chatgptOriginals":own["chatgpt_reader"]==json!(a.uid),"create":own["allow_create"].as_bool().unwrap_or(true),"update":own["allow_update"].as_bool().unwrap_or(true),"delete":own["allow_delete"].as_bool().unwrap_or(true)}}),
        ));
    }
    if !manage {
        return Err(denied());
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| bad())?;
    if v.get("managerId").is_none() || v.get("version").is_none() {
        return Err(bad());
    }
    let p: Policy = serde_json::from_value(v).map_err(|_| bad())?;
    if !matches!(p.mode.as_str(), "work" | "blocked" | "inherit" | "limit") {
        return Err(bad());
    }
    if p.chatgpt_originals && (!admin || p.mode != "work" || !p.update) {
        return Err(denied());
    }
    if json!(p.version) != own["version"] {
        return Err(Error(Code::CONFLICT));
    }
    if p.mode == "work" && (!admin || blocked || root.is_some() && own["mode"] != "work") {
        return Err(denied());
    }
    if p.mode == "limit" && root.is_none() {
        return Err(bad());
    }
    if let Some(uid) = p.manager_id {
        if !admin || p.mode != "work" {
            return Err(denied());
        }
        sqlx::query("SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' FOR SHARE OF m,a").bind(a.space).bind(uid).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    }
    sqlx::query("DELETE FROM ai_folder_policy WHERE folder_id=$1 AND space_id=$2")
        .bind(id)
        .bind(a.space)
        .execute(&mut *a.tx)
        .await?;
    let after: Option<Value> = if p.mode == "inherit" {
        None
    } else {
        Some(sqlx::query_scalar("INSERT INTO ai_folder_policy AS f(folder_id,space_id,mode,allow_create,allow_update,allow_delete,manager_id,delegated,chatgpt_reader) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING to_jsonb(f)").bind(id).bind(a.space).bind(p.mode).bind(p.create&&allowed("create")).bind(p.update&&allowed("update")).bind(p.delete&&allowed("delete")).bind(p.manager_id).bind(!admin).bind(p.chatgpt_originals.then_some(a.uid)).fetch_one(&mut *a.tx).await?)
    };
    sqlx::query(include_str!("ai-retire.sql"))
        .bind(id)
        .bind(a.space)
        .bind(ids)
        .execute(&mut *a.tx)
        .await?;
    sqlx::query("INSERT INTO ai_policy_history(space_id,folder_id,actor_id,before_policy,after_policy) VALUES($1,$2,$3,$4,$5)").bind(a.space).bind(id).bind(a.uid).bind((!own.is_null()).then_some(own)).bind(after).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Json(json!({"saved":true})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/ai-folders/{id}", get(folder).post(folder))
        .route("/api/ai-jobs/folder/{id}", get(jobs))
        .route("/api/ai-jobs/conflict/{id}", get(conflict))
        .route("/api/ai-jobs/retention", post(retention))
}

async fn conflict(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if !matches!(role(&mut a).await?.as_str(), "admin" | "editor") {
        return Err(denied());
    }
    let response: Value = sqlx::query_scalar(include_str!("conflict.sql"))
        .bind(id)
        .bind(a.uid)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await?
        .ok_or(Error(Code::CONFLICT))?;
    Ok(Json(response))
}
