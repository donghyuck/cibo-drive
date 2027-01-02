use super::*;
use unicode_normalization::UnicodeNormalization;
fn rules(v: &Value) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for r in v.as_array().filter(|v| v.len() <= 100).ok_or_else(bad)? {
        let r: String = r.as_str().ok_or_else(bad)?.trim().nfc().collect();
        if r.is_empty() || out.contains(&r) {
            continue;
        }
        let key = r.strip_prefix('/').unwrap_or(&r);
        let parts: Vec<_> = key.strip_suffix('/').unwrap_or(key).split('/').collect();
        if r.encode_utf16().count() > 2048
            || r.chars().any(|c| c == '\\' || c.is_ascii_control())
            || parts.len() > 24
            || parts.iter().all(|s| matches!(*s, "*" | "**"))
            || parts.iter().any(|s| {
                matches!(*s, "" | "." | "..") || (*s != "**" && s.matches('*').count() > 1)
            })
        {
            return Err(bad());
        }
        out.push(r)
    }
    Ok(out)
}
fn ignored(rules: &[String], path: &str, folder: bool) -> bool {
    let path: String = path.nfc().collect();
    let names: Vec<_> = path.split('/').collect();
    if names.iter().any(|s| s.starts_with('.')) {
        return true;
    }
    rules.iter().any(|rule| {
        let key = rule.strip_suffix('/').unwrap_or(rule);
        let mut reachable = vec![false; names.len() + 1];
        reachable[0] = true;
        if !key.contains('/') {
            reachable.fill(true)
        }
        for part in key.strip_prefix('/').unwrap_or(key).split('/') {
            if part == "**" {
                if let Some(i) = reachable.iter().position(|b| *b) {
                    reachable[i..].fill(true)
                }
            } else {
                for (i, name) in names.iter().enumerate().rev() {
                    reachable[i + 1] = reachable[i]
                        && match part.split_once('*') {
                            Some((a, b)) => {
                                name.len() >= a.len() + b.len()
                                    && name.starts_with(a)
                                    && name.ends_with(b)
                            }
                            None => *name == part,
                        }
                }
                reachable[0] = false
            }
        }
        reachable
            .iter()
            .enumerate()
            .any(|(i, b)| *b && (i < names.len() || !rule.ends_with('/') || folder))
    })
}
fn update(state: &mut Value, v: &Value) -> Result<Vec<String>> {
    if v.as_object().is_none_or(|o| o.len() != 2)
        || !v
            .get("generation")
            .is_some_and(|x| x.is_null() || serde_json::from_value::<Uuid>(x.clone()).is_ok())
    {
        return Err(bad());
    }
    let r = rules(&v["rules"])?;
    if state["generation"] != v["generation"] {
        return Err(conflict());
    }
    let muted: Vec<_> = ["aliases", "exports"]
        .iter()
        .flat_map(|k| state[*k].as_array().into_iter().flatten())
        .filter(|a| {
            a["physical"]
                .as_str()
                .is_some_and(|p| ignored(&r, p, false))
        })
        .map(|a| a["id"].clone())
        .collect();
    if let Some(staged) = state.get_mut("staged").and_then(Value::as_array_mut) {
        staged.retain(|c| {
            !muted.contains(&c["id"])
                && !["path", "from", "target"].iter().any(|k| {
                    c[*k]
                        .as_str()
                        .is_some_and(|p| ignored(&r, p, c["folder"] == true))
                })
        });
    }
    state["generation"] = json!(Uuid::new_v4());
    state["ignore"] = json!(r);
    Ok(r)
}
async fn roots(a: &mut management::Account, id: Uuid) -> Result<Vec<Value>> {
    let v:Value=sqlx::query_scalar("SELECT CASE WHEN root_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots END FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='google' FOR UPDATE").bind(id).bind(a.uid).fetch_one(&mut *a.tx).await?;
    Ok(v.as_array().ok_or_else(conflict)?.clone())
}
fn selected(roots: &[Value], q: &Args) -> Result<String> {
    let root = roots
        .iter()
        .find(|r| q.root.as_ref().is_none_or(|s| r["id"] == s.as_str()))
        .ok_or_else(missing)?;
    Ok(valid(string(&root["id"])?, true)?.into())
}
fn private(v: Value) -> Response {
    ([("cache-control", "private, no-store")], Json(v)).into_response()
}
async fn list(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let roots = roots(&mut a, id).await?;
    let ids = roots
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect::<Vec<_>>();
    let mut rows:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',b.id,'root',b.root_id,'folderId',b.folder_id,'directory',b.directory,'address',s.address,'folderName',b.mcp_review_label,'reviewEnabled',b.mcp_review_label IS NOT NULL,'historyEnabled',b.mcp_history,'wbsFile',b.mcp_wbs_file) FROM google_svn_binding b JOIN personal_svn_connection s ON s.id=b.svn_id WHERE b.drive_id=$1 AND s.account_id=$2 AND b.root_id=ANY($3) ORDER BY b.root_id,b.directory,b.id").bind(id).bind(a.uid).bind(ids).fetch_all(&mut *a.tx).await?;
    let drive = if rows.iter().any(|r| r["root"] != r["folderId"]) {
        Drive::load(&app, &mut a, id, "/google/").await.ok()
    } else {
        None
    };
    let until = tokio::time::Instant::now() + Duration::from_secs(5);
    for row in &mut rows {
        let root = roots
            .iter()
            .find(|r| r["id"] == row["root"])
            .ok_or_else(missing)?;
        row["rootName"] = root["name"].clone();
        let folder = row
            .as_object_mut()
            .ok_or_else(conflict)?
            .remove("folderId")
            .ok_or_else(conflict)?;
        if folder == root["id"] {
            row["folderName"] = root["name"].clone()
        } else if let Some(d) = &drive {
            if let Ok(Ok(chain)) = tokio::time::timeout_at(
                until,
                d.chain(&app, string(&root["id"])?, string(&folder)?),
            )
            .await
            {
                if let Some(f) = chain.last().filter(|f| d.folder(f)) {
                    row["folderName"] = f["name"].clone()
                }
            }
        }
    }
    a.tx.commit().await?;
    Ok(private(json!({"bindings":rows})))
}
async fn link(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<Args>,
    Json(v): Json<Value>,
) -> Result<(Code, Json<Value>)> {
    let mut a = management::member(&app, &h, false).await?;
    let d = Drive::load(&app, &mut a, id, "/google/").await?;
    let root = d.root(&q)?;
    let folder = valid(q.folder.as_deref().ok_or_else(bad)?, true)?;
    let svn: Uuid = serde_json::from_value(v["connectionId"].clone()).map_err(|_| bad())?;
    let path = v["path"].as_str().ok_or_else(bad)?;
    if v.as_object().is_none_or(|o| o.len() != 2) {
        return Err(bad());
    }
    dav::check_dir(&app, &mut a, svn, path).await?;
    let top = d.item(&app, "root").await?;
    let chain = d.chain(&app, string(&top["id"])?, folder).await?;
    if !chain.iter().any(|v| v["id"] == root) || !chain.last().is_some_and(|v| d.folder(v)) {
        return Err(missing());
    }
    let ids = chain
        .iter()
        .map(|v| string(&v["id"]))
        .collect::<Result<Vec<_>>>()?;
    if sqlx::query("SELECT 1 FROM google_svn_binding WHERE drive_id=$1 AND (folder_id=ANY($2) OR $3=ANY(ancestors))").bind(id).bind(&ids).bind(folder).fetch_optional(&mut *a.tx).await?.is_some(){return Err(conflict())}
    let row:Value=sqlx::query_scalar("INSERT INTO google_svn_binding(drive_id,root_id,folder_id,ancestors,svn_id,directory) VALUES ($1,$2,$3,$4,$5,$6) RETURNING jsonb_build_object('id',id,'folderId',folder_id,'address',(SELECT address FROM personal_svn_connection WHERE id=$5),'ignore','[]'::jsonb,'generation',sync_state->>'generation','reviewEnabled',false,'path',directory,'checkedAt',checked_at)").bind(id).bind(root).bind(folder).bind(ids).bind(svn).bind(path).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok((Code::CREATED, Json(row)))
}
async fn change(
    State(app): State<App>,
    h: HeaderMap,
    Path((drive, id)): Path<(Uuid, Uuid)>,
    Query(q): Query<Args>,
    route: MatchedPath,
    body: Bytes,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let root = selected(&roots(&mut a, drive).await?, &q)?;
    let op = route.as_str().rsplit('/').next().ok_or_else(bad)?;
    if matches!(op, "ignore" | "{binding}")
        && !sqlx::query_scalar::<_, bool>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
        )
        .bind(id.to_string())
        .fetch_one(&mut *a.tx)
        .await?
    {
        return Err(conflict());
    }
    if op == "{binding}" {
        let row=sqlx::query("DELETE FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3 AND (commit_log->0 IS NULL OR commit_log->0->>'revision' IS NOT NULL)").bind(drive).bind(root).bind(id).execute(&mut *a.tx).await?;
        if row.rows_affected() != 1 {
            return Err(conflict());
        }
        a.tx.commit().await?;
        return Ok(Code::NO_CONTENT.into_response());
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| bad())?;
    let (folder,review,mut state):(String,bool,Value)=sqlx::query_as("SELECT folder_id,mcp_review_label IS NOT NULL,sync_state FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3 FOR UPDATE").bind(drive).bind(&root).bind(id).fetch_one(&mut *a.tx).await?;
    let result = match op {
        "review-access" => {
            let enabled = v["enabled"].as_bool().ok_or_else(bad)?;
            let label = if enabled {
                let d = Drive::load(&app, &mut a, drive, "/google/").await?;
                let chain = d.chain(&app, &root, &folder).await?;
                let f = chain.last().filter(|f| d.folder(f)).ok_or_else(missing)?;
                Some(string(&f["name"])?.to_owned())
            } else {
                None
            };
            sqlx::query("UPDATE google_svn_binding SET mcp_review_label=$2,mcp_history=(mcp_history AND $2::text IS NOT NULL),mcp_wbs_file=CASE WHEN $2::text IS NULL THEN NULL ELSE mcp_wbs_file END WHERE id=$1").bind(id).bind(label).execute(&mut *a.tx).await?;
            json!({"enabled":enabled})
        }
        "ignore" => {
            let rules = update(&mut state, &v)?;
            sqlx::query("UPDATE google_svn_binding SET sync_state=$2 WHERE id=$1")
                .bind(id)
                .bind(state)
                .execute(&mut *a.tx)
                .await?;
            json!({"rules":rules})
        }
        _ if !review => return Err(missing()),
        "history-access" => {
            let enabled = v["enabled"].as_bool().ok_or_else(bad)?;
            sqlx::query("UPDATE google_svn_binding SET mcp_history=$2 WHERE id=$1")
                .bind(id)
                .bind(enabled)
                .execute(&mut *a.tx)
                .await?;
            json!({"enabled":enabled})
        }
        "wbs-access" => {
            let file = match v.get("fileId") {
                Some(Value::Null) => None,
                Some(Value::String(s)) => Some(valid(s, true)?),
                _ => return Err(bad()),
            };
            if let Some(file) = file {
                let d = Drive::load(&app, &mut a, drive, "/google/").await?;
                let chain = d.chain(&app, &root, file).await?;
                let at = chain
                    .iter()
                    .position(|v| v["id"] == folder)
                    .ok_or_else(denied)?;
                let f = chain.last().ok_or_else(denied)?;
                let size = f["size"]
                    .as_u64()
                    .or_else(|| f["size"].as_str()?.parse().ok())
                    .unwrap_or(0);
                if at + 1 >= chain.len()
                    || f["version"].is_null()
                    || f["capabilities"]["canDownload"] != true
                    || !string(&f["name"])?.to_ascii_lowercase().ends_with(".xlsx")
                    || f["mimeType"]
                        != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    || size == 0
                    || size > MAX as u64
                {
                    return Err(denied());
                }
                let ignore = match state.get("ignore") {
                    Some(v) => rules(v)?,
                    None => Vec::new(),
                };
                let mut path = Vec::new();
                for part in &chain[at + 1..] {
                    let name = string(&part["name"])?;
                    path.push(name);
                    if name.contains('/') || ignored(&ignore, &path.join("/"), d.folder(part)) {
                        return Err(denied());
                    }
                }
            }
            sqlx::query("UPDATE google_svn_binding SET mcp_wbs_file=$2 WHERE id=$1")
                .bind(id)
                .bind(file)
                .execute(&mut *a.tx)
                .await?;
            json!({"fileId":file})
        }
        _ => return Err(missing()),
    };
    a.tx.commit().await?;
    Ok(Json(result).into_response())
}
#[path = "sync.rs"]
pub(crate) mod sync;
pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/compare",
            post(sync::handle),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/apply",
            post(sync::handle),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/task",
            get(sync::handle),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/commit/{action}",
            post(sync::review),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/commit",
            get(log),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/commit-access",
            get(permission).post(permission),
        )
        .route("/api/personal-drives/google/{id}/svn", get(list).post(link))
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}",
            delete(change),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/review-access",
            post(change),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/history-access",
            post(change),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/ignore",
            post(change),
        )
        .route(
            "/api/personal-drives/google/{id}/svn/{binding}/wbs-access",
            post(change),
        )
}
#[test]
fn ignore_paths() {
    let mut state = json!({"aliases":[{"id":"a","physical":"out/temp.bin"}],"staged":[{"id":"a"},{"path":"keep"},{"target":"a/b/x.tmp"}]});
    let v = json!({"generation":null,"rules":["*.tmp","out/","*.tmp","/root/**/test"]});
    let Ok(r) = update(&mut state, &v) else {
        panic!()
    };
    assert_eq!(state["staged"], json!([{"path":"keep"}]));
    assert!(ignored(&r, "root/a/b/test", false));
    assert!(!ignored(&r, "prefix/root/a/test", false));
    assert!(update(&mut state, &v).is_err());
    assert!(rules(&json!(["../x"])).is_err());
}

async fn log(
    State(app): State<App>,
    h: HeaderMap,
    Path((drive, id)): Path<(Uuid, Uuid)>,
    Query(q): Query<Args>,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let root = selected(&roots(&mut a, drive).await?, &q)?;
    let entries: Value = sqlx::query_scalar(
        "SELECT commit_log FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3",
    )
    .bind(drive)
    .bind(root)
    .bind(id)
    .fetch_one(&mut *a.tx)
    .await?;
    let mut history = Vec::new();
    for row in entries.as_array().ok_or_else(conflict)? {
        let mut item = json!({});
        for key in ["id", "at", "author", "message", "revision", "skipped"] {
            if let Some(v) = row.get(key) {
                item[key] = v.clone()
            }
        }
        item["paths"] = Value::Array(
            row["entries"]
                .as_array()
                .ok_or_else(conflict)?
                .iter()
                .map(|e| e["path"].clone())
                .collect(),
        );
        history.push(item)
    }
    let mut out = json!({"history":history});
    if let Some(r) = entries
        .as_array()
        .and_then(|rows| rows.first())
        .filter(|r| r["runtime"] == "rust")
    {
        let n = r["entries"].as_array().map(Vec::len).unwrap_or_default();
        let mut job = json!({"phase":"결과 확인","done":n,"total":n,"skipped":0});
        if r["revision"].is_number() {
            job["revision"] = r["revision"].clone();
        } else {
            job["error"] =
                json!("전송 여부가 불확실합니다. 재전송하지 말고 결과 확인을 실행하세요.");
        }
        out["job"] = job;
    }
    Ok(private(out))
}
async fn permission(
    State(app): State<App>,
    h: HeaderMap,
    Path((drive, id)): Path<(Uuid, Uuid)>,
    Query(q): Query<Args>,
    method: axum::http::Method,
    body: Bytes,
) -> Result<Response> {
    let mut a = management::member(&app, &h, false).await?;
    let root = selected(&roots(&mut a, drive).await?, &q)?;
    let change = if method == axum::http::Method::POST {
        let v: Value = serde_json::from_slice(&body).map_err(|_| bad())?;
        let version = v["version"]
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .ok_or_else(bad)?;
        if v.as_object().is_none_or(|o| o.len() != 2) {
            return Err(bad());
        }
        if !sqlx::query_scalar::<_, bool>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
        )
        .bind(id.to_string())
        .fetch_one(&mut *a.tx)
        .await?
        {
            return Err(conflict());
        }
        Some((version.to_owned(), v["enabled"].as_bool().ok_or_else(bad)?))
    } else {
        None
    };
    let (folder,directory,svn,mut state,address,author):(String,String,Uuid,Value,String,String)=sqlx::query_as("SELECT b.folder_id,b.directory,b.svn_id,b.sync_state,s.address,s.username FROM google_svn_binding b JOIN personal_svn_connection s ON b.svn_id=s.id WHERE b.drive_id=$1 AND b.root_id=$2 AND b.id=$3 AND s.account_id=$4 FOR UPDATE OF b FOR SHARE OF s").bind(drive).bind(root).bind(id).bind(a.uid).fetch_one(&mut *a.tx).await?;
    let uuid = dav::repository_uuid(&app, &mut a, svn, &directory).await?;
    let target = hash(&json!([id, address, directory, uuid]).to_string());
    let grant = hash(&json!([target, a.uid, folder, svn, author]).to_string());
    let mut enabled = state
        .get("commitGrant")
        .map(|v| *v == grant)
        .unwrap_or_else(|| {
            env::var("CIBO_GOOGLE_SVN_COMMIT_TARGET")
                .unwrap_or_default()
                .split(',')
                .any(|s| s == target)
        });
    let mut version = hash(&json!([grant, state["generation"], enabled]).to_string());
    if let Some((expected, next)) = change {
        if expected != version {
            return Err(conflict());
        }
        if next != enabled {
            state["generation"] = json!(Uuid::new_v4());
            state["commitGrant"] = if next { json!(grant) } else { json!(false) };
            enabled = next;
            version = hash(&json!([grant, state["generation"], enabled]).to_string());
            sqlx::query("UPDATE google_svn_binding SET sync_state=$1,checked_at=NULL WHERE id=$2")
                .bind(state)
                .bind(id)
                .execute(&mut *a.tx)
                .await?;
        }
    }
    a.tx.commit().await?;
    Ok(private(
        json!({"enabled":enabled,"version":version,"author":author,"address":address,"directory":directory}),
    ))
}

// Reuse the same drive checks as the grant screen. A link only permits the
// exact workbook, inside the selected folder and below the current drive root.
pub(crate) async fn workbook(app: &Server, a: &mut Actor, g: &Value) -> Result<Value> {
    let id = records::id(&g["drive"])?;
    let file = valid(string(&g["wbs"])?, true)?;
    let root = string(&g["root"])?;
    let mut owner = management::Account {
        uid: a.uid,
        space: Some(a.space),
        tx: app.pool.begin().await?,
    };
    let drive = Drive::load(app, &mut owner, id, "/google/").await?;
    if !drive.roots.iter().any(|v| v["id"] == root) {
        return Err(denied());
    }
    let chain = drive.chain(app, root, file).await?;
    let at = chain
        .iter()
        .position(|v| v["id"] == g["folder"])
        .ok_or_else(denied)?;
    let info = chain.last().ok_or_else(denied)?;
    let size = info["size"]
        .as_u64()
        .or_else(|| info["size"].as_str()?.parse().ok())
        .filter(|n| *n > 0 && *n <= MAX as u64)
        .ok_or_else(denied)?;
    if at + 1 >= chain.len()
        || info["version"].is_null()
        || info["capabilities"]["canDownload"] != true
        || info["mimeType"] != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        || !string(&info["name"])?
            .to_ascii_lowercase()
            .ends_with(".xlsx")
    {
        return Err(denied());
    }
    let ignore = g["state"]
        .get("ignore")
        .map(rules)
        .transpose()?
        .unwrap_or_default();
    let mut path = vec![];
    for part in &chain[at + 1..] {
        let name = string(&part["name"])?;
        path.push(name);
        if name.starts_with('.')
            || name.contains('/')
            || ignored(&ignore, &path.join("/"), drive.folder(part))
        {
            return Err(denied());
        }
    }
    let r = app
        .http
        .get(drive.base(file)?)
        .bearer_auth(&drive.access)
        .query(&[("alt", "media")])
        .send()
        .await?;
    let bytes = auth::bytes(r, size as usize).await?;
    if bytes.len() != size as usize || drive.chain(app, root, file).await? != chain {
        return Err(conflict());
    }
    owner.tx.commit().await?;
    let mut tmp = tokio::fs::File::from_std(tempfile::tempfile()?);
    tmp.write_all(&bytes).await?;
    tmp.flush().await?;
    drop(bytes);
    let data = extraction::decode(tmp.into_std().await, ".xlsx".into(), "--wbs").await?;
    if !data["rows"].is_array() {
        return Err(bad());
    }
    Ok(
        json!({"id":file,"version":info["version"],"path":format!("{}/{}",string(&g["label"])?,path.join("/")),"rows":data["rows"]}),
    )
}
