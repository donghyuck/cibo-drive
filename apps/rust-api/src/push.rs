// Outbound reviews are bound to the team, personal credentials and SVN snapshot.
// Only pending reviews may be rejected. No outbound submission in this runtime.
use super::*;
use unicode_normalization::UnicodeNormalization;

fn under(path: &str, dir: &str) -> bool {
    path == dir || path.strip_prefix(dir).is_some_and(|p| p.starts_with('/'))
}
fn reason(row: &mut Value, s: &str) {
    if row["reason"].is_null() {
        row["reason"] = json!(s)
    }
}
fn send_plan(
    base: &[Base],
    files: &[Local],
    remote: &[Remote],
    deleted: &HashSet<Uuid>,
    rights: [bool; 3],
    meta: &HashMap<Uuid, (Option<i64>, Option<String>)>,
) -> Vec<Value> {
    let by_id: HashMap<_, _> = base.iter().map(|x| (x.id, x)).collect();
    let now: HashMap<_, _> = files.iter().map(|x| (x.id, x)).collect();
    let src: HashMap<_, _> = remote.iter().map(|x| (x.path.as_str(), x)).collect();
    let mut spellings = HashMap::new();
    let mut ambiguous = HashSet::new();
    for path in remote
        .iter()
        .map(|x| &x.path)
        .chain(files.iter().map(|x| &x.path))
    {
        let key: String = path.nfc().collect();
        if spellings
            .insert(key.clone(), path)
            .is_some_and(|s| s != path)
        {
            ambiguous.insert(key);
        }
    }
    let mut changes = Vec::new();
    for id in files.iter().map(|x| x.id).chain(
        base.iter()
            .filter(|b| !now.contains_key(&b.id))
            .map(|b| b.id),
    ) {
        let (b, l) = (by_id.get(&id), now.get(&id));
        let old = b.map(|x| x.path.as_str());
        let path = l.map(|x| x.path.as_str()).or(old).unwrap();
        let put = l.is_some_and(|f| !f.folder && b.is_none_or(|b| b.hash != f.hash));
        let action = match (l, old) {
            (None, _) => "delete",
            (_, None) => "add",
            (_, Some(s)) if s != path => {
                if parent(s) == parent(path) {
                    "rename"
                } else {
                    "move"
                }
            }
            _ if put || l.is_some_and(|x| x.nested) => "modify",
            _ => continue,
        };
        let mut row = if let Some(f) = l {
            let (size, author) = meta.get(&id).cloned().unwrap_or_default();
            json!({"id":id,"path":path,"hash":f.hash,"folder":f.folder,"revision":f.revision,"protected":f.nested,"size":size,"author":author})
        } else {
            let mut v = json!(b.unwrap());
            v["revision"] = json!(-1);
            v
        };
        if let Some(b) = b {
            row["from"] = json!(b.path);
            row["etag"] = json!(b.etag)
        }
        row["group"] = json!(id);
        row["action"] = json!(action);
        row["put"] = json!(put);
        let both = [Some(path), old];
        if l.is_some_and(|l| l.nested)
            || both
                .iter()
                .flatten()
                .any(|s| !visible(s, false, false, true))
        {
            reason(&mut row, "숨김 항목 또는 별도 연결")
        } else if l.is_none() && !deleted.contains(&id) {
            reason(&mut row, "원본 삭제 여부 확인 필요")
        } else if b.is_some_and(|b| {
            src.get(b.path.as_str())
                .is_none_or(|r| r.folder != b.folder || r.etag != b.etag)
        }) {
            reason(&mut row, "SVN 변경 충돌")
        } else if old != Some(path) && src.contains_key(path) {
            reason(&mut row, "대상 경로 충돌")
        } else if put && row["hash"].is_null() {
            reason(&mut row, "체크섬 확인 필요")
        } else if both.iter().flatten().any(|s| {
            s.split('/').any(|n| {
                matches!(n, "" | "." | "..")
                    || n.trim() != n
                    || n.contains(['%', '@', '\\'])
                    || n.encode_utf16().count() > 200
                    || n.chars().any(|c| c.is_control())
            })
        }) {
            reason(&mut row, "지원하지 않는 경로")
        }
        changes.push(row);
    }
    let mut dirs = (0..changes.len())
        .filter(|i| changes[*i]["folder"] == true)
        .collect::<Vec<_>>();
    dirs.sort_by_key(|i| changes[*i]["path"].as_str().unwrap().encode_utf16().count());
    for i in dirs {
        let d = changes[i].clone();
        let path = d["path"].as_str().unwrap();
        let from = d["from"].as_str();
        for c in &mut changes {
            if under(c["path"].as_str().unwrap(), path)
                || from
                    .zip(c["from"].as_str())
                    .is_some_and(|(a, b)| under(b, a))
            {
                c["group"] = d["group"].clone()
            }
        }
        if let Some(from) = from {
            if remote.iter().any(|r| {
                under(&r.path, from) && !base.iter().any(|b| b.path == r.path && b.etag == r.etag)
            }) {
                changes[i]["reason"] = json!("하위 SVN 변경 확인 필요")
            }
            for b in base.iter().filter(|b| under(&b.path, from)) {
                let dest = now.get(&b.id);
                if if d["action"] == "delete" {
                    dest.is_some()
                } else {
                    dest.is_none_or(|l| l.path != format!("{path}{}", &b.path[from.len()..]))
                } {
                    changes[i]["reason"] = json!("하위 경로 변경 확인 필요")
                }
            }
        }
    }
    for step in 0..2 {
        let blocked = changes
            .iter()
            .filter(|c| c["reason"].is_string())
            .map(|c| c["group"].as_str().unwrap().to_owned())
            .collect::<HashSet<_>>();
        for c in &mut changes {
            if blocked.contains(c["group"].as_str().unwrap()) {
                reason(
                    c,
                    if step == 0 {
                        "상위 또는 하위 항목 보류"
                    } else {
                        "같은 폴더의 변경 보류"
                    },
                )
            }
            let ok = match c["action"].as_str().unwrap() {
                "add" => rights[0],
                "modify" => rights[1],
                "delete" => rights[2],
                _ => rights[0] && rights[2] && (c["put"] != true || rights[1]),
            };
            if !ok {
                reason(c, "SVN 연결 설정에서 해당 커밋 작업이 차단되었습니다.")
            }
            if ambiguous.contains(&c["path"].as_str().unwrap().nfc().collect::<String>()) {
                reason(c, "동일한 이름의 SVN 경로가 있습니다.")
            }
        }
    }
    changes.sort_by(|a, b| order(a["path"].as_str().unwrap(), b["path"].as_str().unwrap()));
    changes
}

pub(crate) async fn inspect(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
    method: axum::http::Method,
    Query(q): Query<HashMap<String, String>>,
    body: axum::body::Bytes,
) -> Result<Response> {
    static SLOTS: Semaphore = Semaphore::const_new(3);
    let mut a = actor(&app, &h, false).await?;
    let preview = method == axum::http::Method::POST;
    let v: Value = if preview {
        serde_json::from_slice(&body).map_err(|_| bad())?
    } else {
        json!(q)
    };
    let conn = records::id(&v["connectionId"])?;
    let message = v["message"].as_str().unwrap_or("").trim();
    if preview && (message.is_empty() || message.encode_utf16().count() > 1000) {
        return Err(bad());
    }
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| Error(Code::TOO_MANY_REQUESTS))?;
    let link:Value=sqlx::query_scalar(concat!(include_str!("tree.sql"),"SELECT jsonb_build_object('binding',p.connection_id,'path',p.directory,'uuid',p.repository_uuid,'base',p.sync_baseline,
        'push',jsonb_build_array(p.push_create AND drive_root_allowed($2,$1,d.storage_id,'create'),p.push_update AND drive_root_allowed($2,$1,d.storage_id,'update'),p.push_delete AND drive_root_allowed($2,$1,d.storage_id,'delete')),
        'pull',jsonb_build_array(p.allow_create AND drive_root_allowed($2,$1,d.storage_id,'create'),p.allow_update AND drive_root_allowed($2,$1,d.storage_id,'update'),p.allow_delete AND drive_root_allowed($2,$1,d.storage_id,'delete')))
        FROM tree d JOIN svn_folder_policy p ON p.folder_id=d.artcl_idntfr AND p.space_id=$1
        JOIN personal_svn_connection src ON src.id=p.connection_id
        JOIN personal_svn_connection own ON own.id=$5 AND own.address=src.address AND own.account_id=$2
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=$2
        WHERE d.artcl_idntfr=$4 AND m.team_role_cd IN ('admin','editor') FOR SHARE OF p,src,own,m"))
        .bind(a.space).bind(a.uid).bind(false).bind(folder).bind(conn).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let binding = records::id(&link["binding"])?;
    let dir = link["path"].as_str().ok_or_else(conflict)?;
    let push: [bool; 3] = serde_json::from_value(link["push"].clone()).map_err(|_| conflict())?;
    let pull: [bool; 3] = serde_json::from_value(link["pull"].clone()).map_err(|_| conflict())?;
    let base: Vec<Base> = serde_json::from_value(link["base"].clone()).map_err(|_| conflict())?;
    let mut owner = management::Account {
        uid: a.uid,
        space: Some(a.space),
        tx: a.tx,
    };
    let login = credentials(&mut owner, conn).await?;
    let can_push = push.contains(&true)
        && repositories::allowed(
            &target(&login.address)?.origin().ascii_serialization(),
            "SVN_COMMIT",
        )
        .is_ok();
    let can_pull = binding == conn;
    if !can_push && (preview || !can_pull) {
        return Err(denied());
    }
    let info = if can_push {
        let (uuid, rev) = repository_info(&app, &mut owner, conn, dir).await?;
        if link["uuid"].is_string() && link["uuid"] != json!(uuid) {
            return Err(conflict());
        }
        Some((uuid, rev.ok_or_else(upstream)?))
    } else {
        None
    };
    let remote = timeout(Duration::from_secs(90), scan(&app, &login, dir, true, true))
        .await
        .map_err(|_| upstream())??;
    if let Some((id, rev)) = info {
        if repository_info(&app, &mut owner, conn, dir).await? != (id, Some(rev)) {
            return Err(conflict());
        }
    }
    a.tx = owner.tx;
    let files = local(&mut a, folder, true, true).await?;
    let ids: Vec<_> = files.iter().map(|f| f.id).collect();
    let rows:Vec<(Uuid,Option<i64>,Option<String>)>=sqlx::query_as("SELECT d.artcl_idntfr,d.file_sz::bigint,(SELECT u.user_eml_addr FROM chg_hstry h JOIN user_acnt u ON u.acnt_idntfr=h.oprtr_acnt_idntfr WHERE h.trgt_idntfr=d.artcl_idntfr ORDER BY h.chg_hstry_sn DESC LIMIT 1) FROM doc_artcl d WHERE d.doc_space_idntfr=$1 AND d.artcl_idntfr=ANY($2)").bind(a.space).bind(&ids).fetch_all(&mut *a.tx).await?;
    let meta = rows
        .into_iter()
        .map(|(id, n, s)| (id, (n, s)))
        .collect::<HashMap<_, _>>();
    let deleted:Vec<Uuid>=sqlx::query_scalar("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2) AND del_grp_idntfr IS NOT NULL").bind(a.space).bind(base.iter().map(|f|f.id).collect::<Vec<_>>()).fetch_all(&mut *a.tx).await?;
    let mut send = send_plan(
        &base,
        &files,
        &remote,
        &deleted.into_iter().collect(),
        push,
        &meta,
    );
    if preview {
        let (uuid, rev) = info.ok_or_else(denied)?;
        if let Some(selected) = v.get("itemIds") {
            let selected = selected
                .as_array()
                .filter(|s| !s.is_empty() && s.len() <= 100)
                .ok_or_else(bad)?;
            let ids = selected
                .iter()
                .map(records::id)
                .collect::<Result<HashSet<_>>>()?;
            for id in ids.iter() {
                let row = send
                    .iter()
                    .find(|c| c["id"] == json!(id))
                    .ok_or_else(conflict)?;
                if row["folder"] == true
                    || row["reason"].is_string()
                    || !matches!(row["action"].as_str(), Some("add" | "modify"))
                    || row["group"] != row["id"]
                    || send.iter().filter(|c| c["group"] == row["group"]).count() != 1
                {
                    return Err(conflict());
                }
            }
            send.retain(|c| records::id(&c["id"]).is_ok_and(|id| ids.contains(&id)));
        }
        let (review,expires):(Uuid,String)=sqlx::query_as(r#"INSERT INTO svn_commit_review(folder_id,space_id,actor,connection_id,binding_id,directory,repository_uuid,base_revision,message,changes)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#)
            .bind(folder).bind(a.space).bind(a.uid).bind(conn).bind(binding).bind(dir).bind(uuid.to_string()).bind(rev).bind(message).bind(json!(send)).fetch_one(&mut *a.tx).await?;
        a.tx.commit().await?;
        return Ok(Json(json!({"id":review,"expires_at":expires,"changes":send,"account":login.username,"revision":rev,"message":message})).into_response());
    }
    let hidden = v["hidden"] == "1";
    let recursive = v["children"] != "0";
    let src: Vec<_> = remote
        .into_iter()
        .filter(|x| visible(&x.path, x.folder, hidden, recursive))
        .collect();
    let local: Vec<_> = files
        .into_iter()
        .filter(|x| visible(&x.path, x.folder, hidden, recursive))
        .collect();
    let filtered: Vec<_> = base
        .iter()
        .filter(|x| visible(&x.path, x.folder, hidden, recursive))
        .cloned()
        .collect();
    let incoming = plan(&src, &local, &filtered, pull);
    let mut updates = Vec::new();
    if can_pull && pull[1] {
        for f in local.iter().filter(|x| !x.folder) {
            if let Ok(c) = overwrite(&incoming, &src, &local, &base, f.id, binding, dir) {
                updates.push(c)
            }
        }
    }
    send.retain(|c| {
        c["protected"] != true && visible(c["path"].as_str().unwrap(), false, false, true)
    });
    let mut outgoing = HashSet::new();
    for row in &mut send {
        for k in ["path", "from"] {
            if let Some(p) = row[k].as_str() {
                outgoing.insert(p.to_owned());
            }
        }
        row["size"] = json!(meta
            .get(&records::id(&row["id"])?)
            .and_then(|m| m.0)
            .unwrap_or(0));
        if !can_push {
            reason(row, "SVN 커밋이 비활성화되어 있습니다.")
        }
        if row.get("reason").is_none() {
            row["reason"] = Value::Null
        }
    }
    let mut receive: Vec<_> = incoming
        .into_iter()
        .filter(|c| !outgoing.contains(c["path"].as_str().unwrap()))
        .collect();
    for row in &mut receive {
        if let Some(f) = local.iter().find(|x| row["path"] == x.path) {
            row["id"] = json!(f.id)
        }
        if !can_pull {
            row["afterChildren"] = json!(false);
            reason(row, "연결 소유자만 가져올 수 있습니다.")
        }
    }
    let now: String = sqlx::query_scalar(
        r#"SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .fetch_one(&mut *a.tx)
    .await?;
    Ok(Json(json!({"revision":info.map(|i|i.1),"canPull":can_pull,"canPush":can_push,"fileUpdates":updates,"receive":receive,"send":send,"checkedAt":now})).into_response())
}
pub(crate) async fn decide(
    State(app): State<App>,
    h: HeaderMap,
    Path((folder, review, action)): Path<(Uuid, Uuid, String)>,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let status:String=sqlx::query_scalar("SELECT status FROM svn_commit_review WHERE id=$1 AND folder_id=$2 AND actor=$3 AND space_id=$4 FOR UPDATE").bind(review).bind(folder).bind(a.uid).bind(a.space).fetch_one(&mut *a.tx).await?;
    if action != "reject" {
        if matches!(action.as_str(), "approve" | "verify") {
            return Err(Error(Code::NOT_IMPLEMENTED));
        }
        return Err(conflict());
    }
    if status != "pending" {
        return Err(conflict());
    }
    sqlx::query("UPDATE svn_commit_review SET status='rejected' WHERE id=$1 AND status='pending'")
        .bind(review)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
