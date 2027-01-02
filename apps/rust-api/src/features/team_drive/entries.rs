use crate::*;
use cloud_auth::{bad, denied};
use serde::Serialize;
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn missing() -> Error {
    Error(Code::NOT_FOUND)
}
// The confirmation digest must match the field order of the Node JSON representation.
#[derive(Serialize, Deserialize)]
struct Link {
    folder_id: Uuid,
    connection_id: Uuid,
    directory: String,
    revision: String,
    manage: bool,
    busy: bool,
}
#[derive(Serialize, Deserialize)]
struct Impact {
    artcl_nm: String,
    up_artcl_idntfr: Option<Uuid>,
    folders: i32,
    files: i32,
    links: Option<Vec<Link>>,
}
async fn plan(a: &mut Actor, id: Uuid) -> Result<(Value, Vec<Uuid>)> {
    let sqlx::types::Json(row): sqlx::types::Json<Impact> =
        sqlx::query_scalar(include_str!("sql/entry-impact.sql"))
            .bind(a.space)
            .bind(a.uid)
            .bind(false)
            .bind(id)
            .fetch_one(&mut *a.tx)
            .await?;
    let token = hash(&serde_json::to_string(&(a.uid, a.space, id, &row)).map_err(|_| bad())?);
    let links = row.links.unwrap_or_default();
    let direct = links.iter().find(|l| l.folder_id == id);
    Ok((
        json!({"folders":row.folders,"files":row.files,"connections":links.len(),"linked":direct.is_some(),"canDisconnect":direct.is_some_and(|l|l.manage),"busy":links.iter().any(|l|l.busy),"token":token}),
        links.iter().map(|l| l.folder_id).collect(),
    ))
}
async fn impact(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(plan(&mut a, id).await?.0))
}
async fn trash(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND (team_role_cd<>'viewer' OR trash_purge_yn)").bind(a.space).bind(a.uid).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let mut rows:Vec<Value>=sqlx::query_scalar(r#"SELECT jsonb_build_object('id',artcl_idntfr,'name',artcl_nm,'folder',s3_objt_key IS NULL,'trashed_at',to_char(del_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'canRestore',drive_root_allowed($2,$1,storage_id,'update'),'canPurge',drive_root_allowed($2,$1,storage_id,'purge'))
 FROM doc_artcl JOIN object_storage USING(storage_id) WHERE doc_space_idntfr=$1 AND del_grp_idntfr=artcl_idntfr AND owner_space_idntfr=$1 ORDER BY del_dt DESC,artcl_idntfr"#).bind(a.space).bind(a.uid).fetch_all(&mut *a.tx).await?;
    let ids = rows
        .iter()
        .filter(|r| r["folder"] == true)
        .map(|r| records::id(&r["id"]))
        .collect::<Result<Vec<_>>>()?;
    if !ids.is_empty() {
        let links: Vec<Value> = sqlx::query_scalar(include_str!("sql/trash-links.sql"))
            .bind(a.space)
            .bind(ids)
            .bind(a.uid)
            .fetch_all(&mut *a.tx)
            .await?;
        for l in links {
            let url = url::Url::parse(l["address"].as_str().ok_or_else(bad)?).map_err(|_| bad())?;
            let name = url
                .path()
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .filter(|v| !v.is_empty())
                .or(url.host_str())
                .ok_or_else(bad)?;
            let mut svn = json!({"repository":dav::decode(name)?,"path":l["directory"],"push":{"create":l["push_create"],"update":l["push_update"],"delete":l["push_delete"]},"create":l["allow_create"],"update":l["allow_update"],"delete":l["allow_delete"]});
            if l["owned"] == true {
                svn["address"] = l["address"].clone()
            } else if l["admin"] == true {
                svn["canDisconnect"] = json!(true)
            }
            if let Some(item) = rows.iter_mut().find(|r| r["id"] == l["folder_id"]) {
                item["svn"] = svn
            }
        }
    }
    Ok(Json(rows))
}
fn checked<'a>(s: &'a str, old: &str, file: bool) -> Result<&'a str> {
    let name = s.trim();
    if matches!(name, "" | "." | "..")
        || s.encode_utf16().count() > 200
        || s.chars().any(|c| c.is_control() || "/\\".contains(c))
    {
        return Err(bad());
    }
    let ext = |x: &str| {
        std::path::Path::new(x)
            .extension()
            .map(|s| s.to_string_lossy().to_lowercase())
    };
    if file && ext(old) != ext(name) {
        return Err(bad());
    }
    Ok(name)
}
async fn change(
    State(app): State<App>,
    h: HeaderMap,
    Path((id, op)): Path<(Uuid, String)>,
    body: axum::body::Bytes,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let v: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|_| bad())?
    };
    apply(&mut a, id, &op, &v).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub(crate) async fn apply(a: &mut Actor, id: Uuid, op: &str, v: &Value) -> Result<()> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *a.tx)
        .await?;
    let (old,parent,file,storage,batch,allowed):(String,Option<Uuid>,bool,i32,Option<Uuid>,bool)=sqlx::query_as("SELECT artcl_nm,up_artcl_idntfr,s3_objt_key IS NOT NULL,storage_id,del_grp_idntfr,drive_root_allowed($3,$2,storage_id,$4) FROM doc_artcl JOIN object_storage USING(storage_id) WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND owner_space_idntfr=$2").bind(id).bind(a.space).bind(a.uid).bind(if op=="trash"{"delete"}else{"update"}).fetch_one(&mut *a.tx).await?;
    if batch != (op == "restore").then_some(id) {
        return Err(missing());
    }
    if !allowed {
        return Err(denied());
    }
    let parent = parent.ok_or_else(bad)?;
    if v.get("expectedParent").is_some_and(|p| *p != json!(parent)) {
        return Err(conflict());
    }
    match op {
        "rename" => {
            if v.get("expectedName").is_some_and(|n| *n != old) {
                return Err(conflict());
            }
            let name = checked(v["name"].as_str().ok_or_else(bad)?, &old, file)?;
            sqlx::query("UPDATE doc_artcl SET artcl_nm=$2 WHERE artcl_idntfr=$1")
                .bind(id)
                .bind(name)
                .execute(&mut *a.tx)
                .await?;
        }
        "move" => {
            let dest = records::id(&v["parent"])?;
            let (other,cycle,can):(i32,bool,bool)=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT storage_id,$5=ANY(ids),drive_root_allowed($2,$1,storage_id,'create') FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL")).bind(a.space).bind(a.uid).bind(false).bind(dest).bind(id).fetch_one(&mut *a.tx).await?;
            if !can {
                return Err(denied());
            }
            if other != storage {
                return Err(conflict());
            }
            if cycle {
                return Err(bad());
            }
            sqlx::query("UPDATE doc_artcl SET up_artcl_idntfr=$2 WHERE artcl_idntfr=$1")
                .bind(id)
                .bind(dest)
                .execute(&mut *a.tx)
                .await?;
        }
        "trash" | "disconnect" => {
            let disconnect = op == "disconnect";
            if disconnect || !file {
                let (p, mut ids) = plan(a, id).await?;
                if disconnect && p["canDisconnect"] != true {
                    return Err(denied());
                }
                if p["busy"] == true
                    || (!ids.is_empty() || v.get("impactToken").is_some())
                        && v["impactToken"] != p["token"]
                {
                    return Err(conflict());
                }
                if disconnect {
                    ids = vec![id]
                }
                if !ids.is_empty() {
                    sqlx::query("UPDATE svn_commit_review SET status='cancelled' WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) AND status='pending'").bind(a.space).bind(ids).execute(&mut *a.tx).await?;
                }
            }
            if disconnect {
                if sqlx::query("DELETE FROM svn_folder_policy WHERE space_id=$1 AND folder_id=$2")
                    .bind(a.space)
                    .bind(id)
                    .execute(&mut *a.tx)
                    .await?
                    .rows_affected()
                    != 1
                {
                    return Err(conflict());
                }
            } else {
                sqlx::query("WITH RECURSIVE subtree(id) AS (SELECT $1::uuid UNION ALL SELECT d.artcl_idntfr FROM doc_artcl d JOIN subtree t ON d.up_artcl_idntfr=t.id JOIN object_storage s ON s.storage_id=d.storage_id WHERE d.del_grp_idntfr IS NULL AND d.doc_space_idntfr=$2 AND s.owner_space_idntfr=$2) UPDATE doc_artcl SET del_grp_idntfr=$1,del_dt=now() WHERE artcl_idntfr IN (SELECT id FROM subtree)").bind(id).bind(a.space).execute(&mut *a.tx).await?;
            }
        }
        "restore" => {
            sqlx::query("SELECT 1 FROM doc_artcl JOIN object_storage USING(storage_id) WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND owner_space_idntfr=$2").bind(parent).bind(a.space).fetch_optional(&mut *a.tx).await?.ok_or_else(conflict)?;
            let name = checked(
                if v["name"].is_null() {
                    &old
                } else {
                    v["name"].as_str().ok_or_else(bad)?
                },
                &old,
                file,
            )?;
            sqlx::query("UPDATE doc_artcl d SET artcl_nm=CASE WHEN artcl_idntfr=$1 THEN $2 ELSE artcl_nm END,del_grp_idntfr=NULL,del_dt=NULL FROM object_storage s WHERE d.del_grp_idntfr=$1 AND d.doc_space_idntfr=$3 AND d.storage_id=s.storage_id AND s.owner_space_idntfr=$3").bind(id).bind(name).bind(a.space).execute(&mut *a.tx).await?;
        }
        _ => return Err(missing()),
    }
    sqlx::query(
        "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)",
    )
    .bind(a.uid)
    .bind(format!("entry.{op}"))
    .bind(id)
    .execute(&mut *a.tx)
    .await?;
    Ok(())
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/trash", get(trash))
        .route("/api/entries/{id}/impact", get(impact))
        .route("/api/entries/{id}/{action}", post(change))
}
