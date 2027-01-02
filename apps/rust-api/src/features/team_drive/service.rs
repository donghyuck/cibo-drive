use super::repo;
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
pub(super) struct Impact {
    artcl_nm: String,
    up_artcl_idntfr: Option<Uuid>,
    folders: i32,
    files: i32,
    links: Option<Vec<Link>>,
}
pub(super) async fn plan(a: &mut Actor, id: Uuid) -> Result<(Value, Vec<Uuid>)> {
    let sqlx::types::Json(row): sqlx::types::Json<Impact> =
        repo::impact(&mut a.tx, a.space, a.uid, id).await?;
    let token = hash(&serde_json::to_string(&(a.uid, a.space, id, &row)).map_err(|_| bad())?);
    let links = row.links.unwrap_or_default();
    let direct = links.iter().find(|l| l.folder_id == id);
    Ok((
        json!({"folders":row.folders,"files":row.files,"connections":links.len(),"linked":direct.is_some(),"canDisconnect":direct.is_some_and(|l|l.manage),"busy":links.iter().any(|l|l.busy),"token":token}),
        links.iter().map(|l| l.folder_id).collect(),
    ))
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

pub(crate) async fn apply(a: &mut Actor, id: Uuid, op: &str, v: &Value) -> Result<()> {
    repo::lock_space(&mut a.tx, a.space).await?;
    let (old, parent, file, storage, batch, allowed): (
        String,
        Option<Uuid>,
        bool,
        i32,
        Option<Uuid>,
        bool,
    ) = repo::current_entry()
        .bind(id)
        .bind(a.space)
        .bind(a.uid)
        .bind(if op == "trash" { "delete" } else { "update" })
        .fetch_one(&mut *a.tx)
        .await?;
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
            repo::rename()
                .bind(id)
                .bind(name)
                .execute(&mut *a.tx)
                .await?;
        }
        "move" => {
            let dest = records::id(&v["parent"])?;
            let (other, cycle, can): (i32, bool, bool) = repo::destination()
                .bind(a.space)
                .bind(a.uid)
                .bind(false)
                .bind(dest)
                .bind(id)
                .fetch_one(&mut *a.tx)
                .await?;
            if !can {
                return Err(denied());
            }
            if other != storage {
                return Err(conflict());
            }
            if cycle {
                return Err(bad());
            }
            repo::move_entry()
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
                    repo::cancel_reviews()
                        .bind(a.space)
                        .bind(ids)
                        .execute(&mut *a.tx)
                        .await?;
                }
            }
            if disconnect {
                if repo::clear_policy(&mut a.tx, a.space, id)
                    .await?
                    .rows_affected()
                    != 1
                {
                    return Err(conflict());
                }
            } else {
                repo::move_tree(&mut a.tx, id, a.space).await?;
            }
        }
        "restore" => {
            repo::lock_entry()
                .bind(parent)
                .bind(a.space)
                .fetch_optional(&mut *a.tx)
                .await?
                .ok_or_else(conflict)?;
            let name = checked(
                if v["name"].is_null() {
                    &old
                } else {
                    v["name"].as_str().ok_or_else(bad)?
                },
                &old,
                file,
            )?;
            repo::set_trash()
                .bind(id)
                .bind(name)
                .bind(a.space)
                .execute(&mut *a.tx)
                .await?;
        }
        _ => return Err(missing()),
    }
    repo::log_change()
        .bind(a.uid)
        .bind(format!("entry.{op}"))
        .bind(id)
        .execute(&mut *a.tx)
        .await?;
    Ok(())
}
