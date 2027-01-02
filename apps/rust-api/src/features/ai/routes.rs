use super::service::{changed, inverse, reconcile, role};
use crate::features::ai::repo;
use crate::*;
use cloud_auth::{bad, denied};
async fn jobs(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let admin = role(&mut a).await? == "admin";
    let jobs: Vec<Value> = repo::list_jobs()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .bind(admin)
        .fetch_all(&mut *a.tx)
        .await?;
    let holds: Vec<Value> = repo::list_holds()
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .fetch_all(&mut *a.tx)
        .await?;
    let keep: Value = repo::retention(&mut a.tx, a.space).await?;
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
    repo::set_retention()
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
        repo::lock_policy_space(&mut a.tx, a.space).await?;
    }
    let role = role(&mut a).await?;
    let admin = role == "admin";
    let (ids, storage): (Vec<Uuid>, i32) = repo::folder_path(&mut a.tx, a.space, a.uid, id).await?;
    let mut rules: Vec<Value> = repo::policies()
        .bind(a.space)
        .bind(&ids)
        .fetch_all(&mut *a.tx)
        .await?;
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
    let drive: Value = repo::drive_permissions()
        .bind(a.uid)
        .bind(a.space)
        .bind(storage)
        .fetch_one(&mut *a.tx)
        .await?;
    let allowed = |op: &str| {
        drive[op] == true && !blocked && rules.iter().all(|p| p[format!("allow_{op}")] == true)
    };
    let manage = drive["update"] == true && (admin || delegated);
    if !save {
        let managers: Vec<Value> = if admin {
            repo::managers(&mut a.tx, a.space).await?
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
        repo::verify_manager(&mut a.tx, a.space, uid)
            .await?
            .ok_or_else(denied)?;
    }
    repo::remove_policy(&mut a.tx, id, a.space).await?;
    let after: Option<Value> = if p.mode == "inherit" {
        None
    } else {
        Some(
            repo::save_policy()
                .bind(id)
                .bind(a.space)
                .bind(p.mode)
                .bind(p.create && allowed("create"))
                .bind(p.update && allowed("update"))
                .bind(p.delete && allowed("delete"))
                .bind(p.manager_id)
                .bind(!admin)
                .bind(p.chatgpt_originals.then_some(a.uid))
                .fetch_one(&mut *a.tx)
                .await?,
        )
    };
    repo::apply_policy()
        .bind(id)
        .bind(a.space)
        .bind(ids)
        .execute(&mut *a.tx)
        .await?;
    repo::record_policy()
        .bind(a.space)
        .bind(id)
        .bind(a.uid)
        .bind((!own.is_null()).then_some(own))
        .bind(after)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"saved":true})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/ai-folders/{id}", get(folder).post(folder))
        .route("/api/ai-jobs/folder/{id}", get(jobs))
        .route("/api/ai-jobs/conflict/{id}", get(conflict).post(resolve))
        .route("/api/ai-jobs/retention", post(retention))
        .route("/api/ai-jobs/{id}/restore", post(undo))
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
    let response: Value = repo::conflicts(&mut a.tx, id, a.uid, a.space)
        .await?
        .ok_or(Error(Code::CONFLICT))?;
    Ok(Json(response))
}

async fn writer(app: &Server, h: &HeaderMap) -> Result<(Actor, bool)> {
    let mut a = actor(app, h, false).await?;
    repo::lock_writer(&mut a.tx, a.space).await?;
    match role(&mut a).await?.as_str() {
        "admin" => Ok((a, true)),
        "editor" => Ok((a, false)),
        _ => Err(denied()),
    }
}
async fn rewind(
    app: &Server,
    h: &HeaderMap,
    who: (Uuid, i32),
    job: Uuid,
    file: Uuid,
    ids: &[Uuid],
) -> Result<()> {
    let (mut a, admin) = writer(app, h).await?;
    if (a.uid, a.space) != who {
        return Err(denied());
    }
    let events: Vec<(Uuid, String, Option<Value>, Value)> = repo::rewind_events()
        .bind(job)
        .bind(file)
        .bind(a.space)
        .bind(a.uid)
        .bind(admin)
        .bind(ids.len() as i64)
        .fetch_all(&mut *a.tx)
        .await?;
    if events.len() != ids.len() || events.iter().zip(ids).any(|(e, i)| e.0 != *i) {
        return Err(changed());
    }
    for pair in events.windows(2) {
        let mut prev = pair[0]
            .2
            .clone()
            .filter(Value::is_object)
            .ok_or_else(changed)?;
        prev["folder"] = pair[1].3["folder"].clone();
        if prev != pair[1].3 {
            return Err(changed());
        }
    }
    let current: Value = repo::current_file(&mut a.tx, file, a.space).await?;
    if current != events[0].3 {
        return Err(changed());
    }
    if current["folder"] == true && repo::lock_file(&mut a.tx, file).await?.is_some() {
        return Err(changed());
    }
    let first = events.last().ok_or_else(changed)?;
    repo::mark_reversed()
        .bind(ids)
        .bind(a.uid)
        .execute(&mut *a.tx)
        .await?;
    let mut parent = &current["parent"];
    if first.1 == "create" {
        if current["trash"].is_null() {
            inverse(&mut a, file, "trash", &Value::Null, parent).await?;
        }
    } else {
        for (_, action, before, _) in &events {
            let op = match action.as_str() {
                "update" => continue,
                "restore" => "trash",
                "trash" => "restore",
                s => s,
            };
            let before = before.as_ref().ok_or_else(changed)?;
            inverse(&mut a, file, op, before, parent).await?;
            parent = &before["parent"];
        }
        if events.iter().any(|e| e.1 == "update") {
            let old = first.2.as_ref().ok_or_else(changed)?;
            if !old["trash"].is_null() {
                return Err(changed());
            }
            repo::allow_update(&mut a.tx, a.space, file)
                .await?
                .ok_or_else(denied)?;
            let _ = files::restore_in(
                app,
                &mut a,
                file,
                &json!({"expectedRevision":current["revision"],"sourceRevision":old["revision"]}),
            )
            .await?;
        }
    }
    a.tx.commit().await?;
    Ok(())
}
async fn undo(
    State(app): State<App>,
    h: HeaderMap,
    Path(job): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let (mut a, admin) = writer(&app, &h).await?;
    let ids: Vec<Uuid> = serde_json::from_value(v["events"].clone()).map_err(|_| bad())?;
    if ids.is_empty() || ids.len() > 200 || v["confirmed"] != true {
        return Err(bad());
    }
    let who = (a.uid, a.space);
    let n = repo::close_job(&mut a.tx, job, a.space, a.uid, admin).await?;
    if n.rows_affected() != 1 {
        return Err(denied());
    }
    let rows: Vec<(Uuid, Uuid)> = repo::affected_files()
        .bind(job)
        .bind(&ids)
        .fetch_all(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    let mut groups: Vec<(Uuid, Vec<Uuid>)> = Vec::new();
    for (id, file) in rows {
        if let Some((_, ids)) = groups.iter_mut().find(|(f, _)| *f == file) {
            ids.push(id)
        } else {
            groups.push((file, vec![id]))
        }
    }
    let mut results = Vec::new();
    for (file, ids) in groups {
        let status = rewind(&app, &h, who, job, file, &ids).await;
        for id in ids {
            results.push(match &status{
                Ok(())=>json!({"id":id,"restored":true}),
                Err(Error(code))=>json!({"id":id,"restored":false,"reason":if *code==Code::FORBIDDEN{"대상 또는 하위 폴더의 AI 작업 권한이 없습니다."}else{"복원할 수 없습니다."}})
            })
        }
    }
    Ok(Json(json!({"results":results})))
}

// Resolve one-to-one text edits only when the stored preview, all three
// versions, and the user's choices describe exactly the same changes.
async fn original_bytes(
    app: &Server,
    target: &storage::Target,
    key: Uuid,
    digest: &str,
) -> Result<Vec<u8>> {
    let url = target
        .bucket
        .get_object(Some(&target.credentials), &key.to_string())
        .sign(Duration::from_secs(60));
    let bytes = cloud_auth::bytes(
        app.http
            .get(url)
            .timeout(Duration::from_secs(30))
            .send()
            .await?,
        2 * 1024 * 1024,
    )
    .await?;
    if format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err(changed());
    }
    Ok(bytes)
}
async fn resolve(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let (mut a, _) = writer(&app, &h).await?;
    if v["confirmed"] != true {
        return Err(changed());
    }
    let _slot = app
        .uploads
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    type Snapshot = (
        Uuid,
        Uuid,
        i32,
        i32,
        Uuid,
        String,
        Uuid,
        String,
        String,
        Vec<u8>,
        Value,
        bool,
        bool,
    );
    let (
        file,
        job,
        previous,
        current,
        old_key,
        old_hash,
        key,
        digest,
        draft_hash,
        draft,
        issue,
        scoped,
        xlsx,
    ): Snapshot = repo::upload_snapshot(&mut a.tx, id, a.uid, a.space)
        .await?
        .ok_or_else(changed)?;
    if v["revision"] != current || format!("{:x}", Sha256::digest(&draft)) != draft_hash {
        return Err(changed());
    }
    let store: i32 = repo::file_storage(&mut a.tx, file).await?;
    let target = storage::route(&app, &mut a, store).await?;
    let base = original_bytes(&app, &target, old_key, &old_hash).await?;
    let team = original_bytes(&app, &target, key, &digest).await?;
    let output = if xlsx {
        let choices = v["choices"].clone();
        tokio::task::spawn_blocking(move || workbook::merge(&base, &draft, &team, &issue, &choices))
            .await
            .map_err(|_| changed())??
    } else {
        reconcile(
            std::str::from_utf8(&base).map_err(|_| changed())?,
            std::str::from_utf8(&draft).map_err(|_| changed())?,
            std::str::from_utf8(&team).map_err(|_| changed())?,
            &issue,
            &v["choices"],
        )?
        .into_bytes()
    };
    let size = output.len() as i64;
    let sha = format!("{:x}", Sha256::digest(&output));
    let mut revision = current;
    if sha != digest {
        let key = Uuid::new_v4();
        repo::set_job()
            .bind(job.to_string())
            .execute(&mut *a.tx)
            .await?;
        files::archive(&mut a, file, scoped).await?;
        revision = repo::update_file()
            .bind(file)
            .bind(key)
            .bind(size)
            .bind(&sha)
            .fetch_one(&mut *a.tx)
            .await?;
        repo::clear_text(&mut a.tx, file).await?;
        repo::queue_text(&mut a.tx, file).await?;
        repo::log_change(&mut a.tx, a.uid, file).await?;
        let url = target
            .bucket
            .put_object(Some(&target.credentials), &key.to_string())
            .sign(Duration::from_secs(60));
        if !app
            .http
            .put(url)
            .timeout(Duration::from_secs(30))
            .body(output)
            .send()
            .await?
            .status()
            .is_success()
        {
            return Err(Error(Code::BAD_GATEWAY));
        }
    }
    let result = json!({"id":file,"size":size,"sha256":sha,"revision":revision,"baseRevision":previous,"appliedToRevision":current,"reworked":true});
    if repo::resolve_upload()
        .bind(id)
        .bind(&result)
        .execute(&mut *a.tx)
        .await?
        .rows_affected()
        != 1
    {
        return Err(changed());
    }
    a.tx.commit().await?;
    Ok(Json(result))
}
#[test]
fn reviewed_text_only() {
    let issue = json!({"count":1,"previews":[{"key":"line:1:1","base":"a\n","draft":"b\n","team":"c\n","simple":true}]});
    assert_eq!(
        reconcile("a\nx", "b\ny", "c\nx", &issue, &json!({"line:1:1":"team"}))
            .ok()
            .unwrap(),
        "c\ny"
    );
    assert!(reconcile("a\nx", "b\ny", "d\nx", &issue, &json!({"line:1:1":"draft"})).is_err());
}
