use super::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, denied};
use ring::hmac;
use std::{collections::HashSet, path::PathBuf, sync::OnceLock};

fn conflict() -> Error {
    Error(Code::CONFLICT)
}
fn archive(s: &str) -> bool {
    s.strip_prefix("cibo-")
        .and_then(|s| s.strip_suffix("Z.tar.gz.age"))
        .is_some_and(|s| {
            s.len() == 15
                && s.bytes().enumerate().all(|(i, c)| {
                    if i == 8 {
                        c == b'T'
                    } else {
                        c.is_ascii_digit()
                    }
                })
        })
}
async fn coverage(files: &[Value], versions: &[Value]) -> Result<Value> {
    let mut keys = HashSet::new();
    let (mut archives, mut unknown) = (0, 0);
    if let Some(dir) = env::var("CIBO_BACKUP_SETTINGS_DIR")
        .ok()
        .filter(|s| s.starts_with('/') && s.len() > 1)
    {
        let dir = PathBuf::from(dir).join("status");
        let inventory = backup::read(dir.join("archives.json")).await?;
        for name in inventory["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["name"].as_str())
            .filter(|s| archive(s))
        {
            let idx = backup::read(dir.join(format!("coverage/{name}.json"))).await?;
            if idx.is_null() {
                unknown += 1;
                continue;
            }
            archives += 1;
            for v in idx.as_array().ok_or_else(conflict)? {
                keys.insert(if let Some(key) = v.as_str() {
                    (1, key.to_owned())
                } else {
                    (
                        v["storageId"].as_i64().ok_or_else(conflict)?,
                        v["key"].as_str().ok_or_else(conflict)?.to_owned(),
                    )
                });
            }
        }
    }
    let count = |rows: &[Value]| {
        rows.iter()
            .filter(|v| {
                keys.contains(&(
                    v["storage_id"].as_i64().unwrap_or_default(),
                    v["key"].as_str().unwrap_or_default().to_owned(),
                ))
            })
            .count()
    };
    Ok(
        json!({"archives":archives,"unknown":unknown,"currentIncluded":count(files),"versionsIncluded":count(versions)}),
    )
}
async fn handle(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let id = match v["scope"].as_str() {
        Some("all") if v.get("id").is_none() => None,
        Some("selected") => {
            Some(Uuid::try_parse(v["id"].as_str().ok_or_else(bad)?).map_err(|_| bad())?)
        }
        _ => return Err(bad()),
    };
    let tx = &mut *a.tx;
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(a.space)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt u USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND u.acnt_stts_cd='active' AND (m.team_role_cd='admin' OR m.trash_purge_yn) FOR SHARE OF m,u").bind(a.uid).bind(a.space).fetch_optional(&mut *tx).await?.ok_or_else(denied)?;
    let entries:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',artcl_idntfr,'batch',del_grp_idntfr,'name',artcl_nm,'trashed',del_dt::text,'storage_id',storage_id,'key',s3_objt_key,'size',file_sz,'allowed',drive_root_allowed($3,$1,storage_id,'purge')) FROM doc_artcl d JOIN object_storage USING(storage_id) WHERE doc_space_idntfr=$1 AND owner_space_idntfr=$1 AND del_grp_idntfr IS NOT NULL AND up_artcl_idntfr IS NOT NULL AND ($2::uuid IS NULL OR del_grp_idntfr=$2) ORDER BY artcl_idntfr FOR UPDATE OF d").bind(a.space).bind(id).bind(a.uid).fetch_all(&mut *tx).await?;
    if entries.is_empty() {
        return Err(conflict());
    }
    if entries.iter().any(|e| e["allowed"] != true) {
        return Err(denied());
    }
    let ids = entries
        .iter()
        .map(|e| serde_json::from_value::<Uuid>(e["id"].clone()).map_err(|_| conflict()))
        .collect::<Result<Vec<_>>>()?;
    if sqlx::query("SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=ANY($1) AND NOT (artcl_idntfr=ANY($1)) LIMIT 1").bind(&ids).fetch_optional(&mut *tx).await?.is_some(){return Err(conflict())}
    let versions:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('storage_id',storage_id,'key',s3_objt_key,'size',file_sz,'owned',EXISTS(SELECT 1 FROM object_storage s WHERE s.storage_id=v.storage_id AND s.owner_space_idntfr=$2)) FROM doc_artcl_ver v WHERE artcl_idntfr=ANY($1) ORDER BY storage_id,s3_objt_key FOR UPDATE").bind(&ids).bind(a.space).fetch_all(&mut *tx).await?;
    if versions.iter().any(|e| e["owned"] != true) {
        return Err(Error(Code::NOT_FOUND));
    }
    let files: Vec<_> = entries
        .iter()
        .filter(|e| !e["key"].is_null())
        .cloned()
        .collect();
    let coverage = coverage(&files, &versions).await?;
    let path = if let Some(id) = id {
        Some(sqlx::query_scalar::<_,String>("WITH RECURSIVE ancestors AS (SELECT artcl_nm,up_artcl_idntfr,0 depth FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 UNION ALL SELECT p.artcl_nm,p.up_artcl_idntfr,depth+1 FROM ancestors JOIN doc_artcl p ON p.artcl_idntfr=ancestors.up_artcl_idntfr AND p.doc_space_idntfr=$1) SELECT artcl_nm FROM ancestors ORDER BY depth DESC").bind(a.space).bind(id).fetch_all(&mut *tx).await?)
    } else {
        None
    };
    let links:Vec<Uuid>=sqlx::query_scalar("SELECT folder_id FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2) ORDER BY folder_id FOR UPDATE").bind(a.space).bind(&ids).fetch_all(&mut *tx).await?;
    static SECRET: OnceLock<hmac::Key> = OnceLock::new();
    let secret =
        SECRET.get_or_init(|| hmac::Key::new(hmac::HMAC_SHA256, &rand::random::<[u8; 32]>()));
    let state = json!([a.uid, a.space, v["scope"], id, path, entries, links, versions, coverage])
        .to_string();
    let tag = hmac::sign(secret, state.as_bytes());
    let token: String = tag.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let objects = files.iter().chain(&versions);
    if route.as_str().ends_with("/preview") {
        let bytes: u64 = objects.clone().filter_map(|e| e["size"].as_u64()).sum();
        let unknown = objects.filter(|e| e["size"].is_null()).count();
        return Ok(Json(
            json!({"svnConnections":links.len(),"path":path,"folders":entries.len()-files.len(),"files":files.len(),"versions":versions.len(),"bytes":bytes,"unknownSizes":unknown,"coverage":coverage,"token":token}),
        ));
    }
    if v["token"] != token {
        return Err(conflict());
    }
    let queued = files.len() + versions.len();
    let objects = Value::Array(objects.cloned().collect());
    sqlx::query("INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) SELECT storage_id,key,now() FROM jsonb_to_recordset($1) AS o(storage_id integer,key text) ON CONFLICT DO NOTHING").bind(objects).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM doc_artcl_ver WHERE artcl_idntfr=ANY($1)")
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) SELECT $1,'entry.purge',artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=ANY($2) AND del_grp_idntfr=artcl_idntfr").bind(a.uid).bind(&ids).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2)")
        .bind(a.space)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"queued":queued})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/trash/purge/preview", post(handle))
        .route("/api/trash/purge/confirm", post(handle))
}
