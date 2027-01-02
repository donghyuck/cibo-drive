use crate::*;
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
    let jobs: Vec<Value> = sqlx::query_scalar(include_str!("sql/ai-jobs.sql"))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .bind(admin)
        .fetch_all(&mut *a.tx)
        .await?;
    let holds: Vec<Value> = sqlx::query_scalar(include_str!("sql/ai-holds.sql"))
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
        include_str!("../../platform/sql/tree.sql"),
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
    sqlx::query(include_str!("sql/ai-retire.sql"))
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
    let response: Value = sqlx::query_scalar(include_str!("sql/conflict.sql"))
        .bind(id)
        .bind(a.uid)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await?
        .ok_or(Error(Code::CONFLICT))?;
    Ok(Json(response))
}

fn changed() -> Error {
    Error(Code::CONFLICT)
}
async fn writer(app: &Server, h: &HeaderMap) -> Result<(Actor, bool)> {
    let mut a = actor(app, h, false).await?;
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    match role(&mut a).await?.as_str() {
        "admin" => Ok((a, true)),
        "editor" => Ok((a, false)),
        _ => Err(denied()),
    }
}
async fn inverse(a: &mut Actor, id: Uuid, op: &str, before: &Value, parent: &Value) -> Result<()> {
    let ops = match op {
        "move" => {
            let dest = records::id(&before["parent"])?;
            sqlx::query("SELECT 1 WHERE ai_allowed($1,$2,'create')")
                .bind(a.space)
                .bind(dest)
                .fetch_optional(&mut *a.tx)
                .await?
                .ok_or_else(denied)?;
            vec!["update", "delete"]
        }
        "trash" => vec!["delete"],
        "restore" => vec!["create"],
        "rename" => vec!["update"],
        _ => return Err(changed()),
    };
    let allowed:Option<bool>=sqlx::query_scalar("WITH RECURSIVE items AS (
        SELECT artcl_idntfr,up_artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$2 AND doc_space_idntfr=$1
        UNION ALL SELECT d.artcl_idntfr,d.up_artcl_idntfr FROM items i JOIN doc_artcl d ON d.up_artcl_idntfr=i.artcl_idntfr WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NOT DISTINCT FROM $3::uuid)
        SELECT bool_and(ai_allowed($1,i.artcl_idntfr,op) AND (i.artcl_idntfr<>$2 OR ai_allowed($1,i.up_artcl_idntfr,op)) AND NOT EXISTS(SELECT FROM ai_folder_policy WHERE folder_id=i.artcl_idntfr AND mode='work')) FROM items i CROSS JOIN unnest($4::text[]) AS op").bind(a.space).bind(id).bind((op=="restore").then_some(id)).bind(ops).fetch_one(&mut *a.tx).await?;
    if allowed != Some(true) {
        return Err(denied());
    }
    entries::apply(
        a,
        id,
        op,
        &json!({"expectedParent":parent,"parent":before["parent"],"name":before["name"]}),
    )
    .await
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
    let events:Vec<(Uuid,String,Option<Value>,Value)>=sqlx::query_as("SELECT e.id,e.action,e.before_state,e.after_state FROM ai_event e JOIN ai_job j ON j.id=e.job_id WHERE j.id=$1 AND e.file_id=$2 AND j.space_id=$3 AND (j.actor=$4 OR $5) AND e.restored_at IS NULL ORDER BY e.created_at DESC LIMIT $6 FOR UPDATE OF e").bind(job).bind(file).bind(a.space).bind(a.uid).bind(admin).bind(ids.len() as i64).fetch_all(&mut *a.tx).await?;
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
    let current:Value=sqlx::query_scalar("SELECT jsonb_build_object('parent',up_artcl_idntfr,'name',artcl_nm,'revision',cn_ver_no,'trash',del_grp_idntfr,'sha256',file_sha256,'folder',s3_objt_key IS NULL) FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 FOR UPDATE").bind(file).bind(a.space).fetch_one(&mut *a.tx).await?;
    if current != events[0].3 {
        return Err(changed());
    }
    if current["folder"] == true
        && sqlx::query(
            "SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL LIMIT 1",
        )
        .bind(file)
        .fetch_optional(&mut *a.tx)
        .await?
        .is_some()
    {
        return Err(changed());
    }
    let first = events.last().ok_or_else(changed)?;
    sqlx::query("UPDATE ai_event SET restored_at=now(),restored_by=$2 WHERE id=ANY($1)")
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
            sqlx::query("SELECT 1 WHERE ai_allowed($1,$2,'update')")
                .bind(a.space)
                .bind(file)
                .fetch_optional(&mut *a.tx)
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
    let n=sqlx::query("UPDATE ai_job SET closed_at=coalesce(closed_at,now()) WHERE id=$1 AND space_id=$2 AND (actor=$3 OR $4)").bind(job).bind(a.space).bind(a.uid).bind(admin).execute(&mut *a.tx).await?;
    if n.rows_affected() != 1 {
        return Err(denied());
    }
    let rows:Vec<(Uuid,Uuid)>=sqlx::query_as("SELECT id,file_id FROM ai_event WHERE job_id=$1 AND id=ANY($2) AND restored_at IS NULL ORDER BY created_at DESC").bind(job).bind(&ids).fetch_all(&mut *a.tx).await?;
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
fn reconcile(
    base: &str,
    draft: &str,
    team: &str,
    issue: &Value,
    choices: &Value,
) -> Result<String> {
    fn lines(s: &str) -> Result<Vec<&str>> {
        if s.len() > 2 * 1024 * 1024 || s.contains(['\0', '\r']) {
            return Err(changed());
        }
        let lines: Vec<_> = s.split_inclusive('\n').collect();
        if lines.len() > 20000 {
            return Err(changed());
        }
        Ok(lines)
    }
    let base = lines(base)?;
    let draft = lines(draft)?;
    let team = lines(team)?;
    let previews = issue["previews"].as_array().ok_or_else(changed)?;
    let decisions = choices.as_object().ok_or_else(changed)?;
    if base.len() != draft.len()
        || base.len() != team.len()
        || previews.is_empty()
        || previews.len() != decisions.len()
        || previews.len() > 50
        || issue["count"] != json!(previews.len())
    {
        return Err(changed());
    }
    let mut count = 0;
    let mut text = String::new();
    for (index, ((base, draft), team)) in base.into_iter().zip(draft).zip(team).enumerate() {
        if base == draft || team == draft {
            text.push_str(team)
        } else if base == team {
            text.push_str(draft)
        } else {
            let key = format!("line:{}:{}", index + 1, index + 1);
            let p = previews
                .iter()
                .find(|v| v["key"] == key && v["simple"] == true)
                .ok_or_else(changed)?;
            for (field, content) in [("base", base), ("team", team), ("draft", draft)] {
                if p[field] != content.chars().take(400).collect::<String>() {
                    return Err(changed());
                }
            }
            text.push_str(match decisions.get(&key).and_then(Value::as_str) {
                Some("team") => team,
                Some("draft") => draft,
                _ => return Err(changed()),
            });
            count += 1;
        }
    }
    if count != previews.len() || text.len() > 2 * 1024 * 1024 {
        return Err(changed());
    }
    Ok(text)
}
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
    let (file,job,previous,current,old_key,old_hash,key,digest,draft_hash,draft,issue,scoped,xlsx):Snapshot=sqlx::query_as(
        "SELECT d.artcl_idntfr,u.job_id,u.prev_ver_no,d.cn_ver_no,b.s3_objt_key,b.file_sha256,d.s3_objt_key,d.file_sha256,u.file_sha256,u.conflict_bytes,u.conflict,m.root_acl_enabled,lower(d.artcl_nm) LIKE '%.xlsx'
        FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
        JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
        JOIN ai_job j ON j.id=u.job_id AND j.actor=$2 AND j.space_id=$3
        JOIN doc_artcl d ON d.artcl_idntfr=u.repl_artcl_idntfr AND d.storage_id=u.storage_id AND d.doc_space_idntfr=$3 AND d.del_grp_idntfr IS NULL
        JOIN doc_artcl_ver b ON b.artcl_idntfr=d.artcl_idntfr AND b.cn_ver_no=u.prev_ver_no AND b.storage_id=d.storage_id AND b.file_sha256=u.base_sha256
        JOIN object_storage s ON s.storage_id=u.storage_id AND s.owner_space_idntfr=$3
        WHERE u.conflict_id=$1 AND u.expry_dt>clock_timestamp() AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3
        AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND t.edit_aprv_yn AND t.original_read_yn
        AND d.cn_ver_no=(u.conflict->>'revision')::int AND d.cn_ver_no-u.prev_ver_no BETWEEN 1 AND 3
        AND d.up_artcl_idntfr=u.up_artcl_idntfr AND d.artcl_nm=u.artcl_nm AND lower(d.artcl_nm) ~ '[.](txt|md|csv|xlsx)$'
        AND length(u.conflict_bytes)=u.file_sz AND u.file_sz<=2097152 AND j.closed_at IS NULL AND j.active_until>now()
        AND u.write_generation=s.write_generation AND NOT s.writes_paused
        AND drive_root_allowed($2,$3,u.storage_id,'update') AND ai_allowed($3,d.artcl_idntfr,'update')
        FOR UPDATE OF u,d FOR SHARE OF t,j,m,b,s").bind(id).bind(a.uid).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(changed)?;
    if v["revision"] != current || format!("{:x}", Sha256::digest(&draft)) != draft_hash {
        return Err(changed());
    }
    let store: i32 = sqlx::query_scalar("SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=$1")
        .bind(file)
        .fetch_one(&mut *a.tx)
        .await?;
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
        sqlx::query("SELECT set_config('cibo.ai_job',$1,true)")
            .bind(job.to_string())
            .execute(&mut *a.tx)
            .await?;
        files::archive(&mut a, file, scoped).await?;
        revision=sqlx::query_scalar("UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,cn_ver_no=cn_ver_no+1,rstr_src_ver_no=NULL WHERE artcl_idntfr=$1 RETURNING cn_ver_no")
            .bind(file).bind(key).bind(size).bind(&sha).fetch_one(&mut *a.tx).await?;
        sqlx::query("DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1")
            .bind(file)
            .execute(&mut *a.tx)
            .await?;
        sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES($1)")
            .bind(file)
            .execute(&mut *a.tx)
            .await?;
        sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.replace',$2)").bind(a.uid).bind(file).execute(&mut *a.tx).await?;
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
    if sqlx::query("UPDATE mcp_upld_req SET saved_result=$2,conflict=NULL,conflict_bytes=NULL,conflict_id=NULL WHERE conflict_id=$1 AND expry_dt>clock_timestamp()").bind(id).bind(&result).execute(&mut *a.tx).await?.rows_affected()!=1{return Err(changed())}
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
