use super::repo;
use crate::*;
use cloud_auth::{bad, denied};
pub(super) async fn role(a: &mut Actor) -> Result<String> {
    repo::team_role(&mut a.tx, a.uid, a.space)
        .await?
        .ok_or_else(denied)
}

pub(super) fn changed() -> Error {
    Error(Code::CONFLICT)
}

pub(super) async fn inverse(
    a: &mut Actor,
    id: Uuid,
    op: &str,
    before: &Value,
    parent: &Value,
) -> Result<()> {
    let ops = match op {
        "move" => {
            let dest = records::id(&before["parent"])?;
            repo::allow_create(&mut a.tx, params!(a.space, dest))
                .await?
                .ok_or_else(denied)?;
            vec!["update", "delete"]
        }
        "trash" => vec!["delete"],
        "restore" => vec!["create"],
        "rename" => vec!["update"],
        _ => return Err(changed()),
    };
    let allowed: Option<bool> = repo::can_reverse(
        &mut a.tx,
        params!(a.space, id, (op == "restore").then_some(id), ops),
    )
    .await?;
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

pub(super) fn reconcile(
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
pub(super) async fn folder(mut a: Actor, id: Uuid, save: bool, body: &[u8]) -> Result<Value> {
    if save {
        repo::lock_policy_space(&mut a.tx, a.space).await?;
    }
    let role = role(&mut a).await?;
    let admin = role == "admin";
    let (ids, storage): (Vec<Uuid>, i32) = repo::folder_path(&mut a.tx, a.space, a.uid, id).await?;
    let mut rules: Vec<Value> = repo::policies(&mut a.tx, params!(a.space, &ids)).await?;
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
    let drive: Value = repo::drive_permissions(&mut a.tx, params!(a.uid, a.space, storage)).await?;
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
        return Ok(
            json!({"admin":admin,"canManage":manage,"managers":managers,"blocked":blocked,"within":root.is_some(),"ceiling":{"create":allowed("create"),"update":allowed("update"),"delete":allowed("delete")},"policy":{"mode":own["mode"].as_str().unwrap_or("inherit"),"version":own["version"],"managerId":own["manager_id"],"chatgptOriginals":own["chatgpt_reader"]==json!(a.uid),"create":own["allow_create"].as_bool().unwrap_or(true),"update":own["allow_update"].as_bool().unwrap_or(true),"delete":own["allow_delete"].as_bool().unwrap_or(true)}}),
        );
    }
    if !manage {
        return Err(denied());
    }
    let p = validate_policy(body, &own, admin, blocked, root.is_some())?;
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
            repo::save_policy(
                &mut a.tx,
                params!(
                    id,
                    a.space,
                    p.mode,
                    p.create && allowed("create"),
                    p.update && allowed("update"),
                    p.delete && allowed("delete"),
                    p.manager_id,
                    !admin,
                    p.chatgpt_originals.then_some(a.uid)
                ),
            )
            .await?,
        )
    };
    repo::apply_policy(&mut a.tx, params!(id, a.space, ids)).await?;
    repo::record_policy(
        &mut a.tx,
        params!(a.space, id, a.uid, (!own.is_null()).then_some(own), after),
    )
    .await?;
    a.tx.commit().await?;
    Ok(json!({"saved":true}))
}

fn validate_policy(
    body: &[u8],
    own: &Value,
    admin: bool,
    blocked: bool,
    within: bool,
) -> Result<Policy> {
    let v: Value = serde_json::from_slice(body).map_err(|_| bad())?;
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
    if p.mode == "work" && (!admin || blocked || within && own["mode"] != "work") {
        return Err(denied());
    }
    if p.mode == "limit" && !within {
        return Err(bad());
    }
    Ok(p)
}

#[test]
fn policy_requires_authority_and_current_version() {
    let mut v = json!({"mode":"work","managerId":null,"version":null,"update":true,"create":true,"delete":false});
    let check = |v: &Value, admin, blocked, within| {
        validate_policy(
            v.to_string().as_bytes(),
            &Value::Null,
            admin,
            blocked,
            within,
        )
        .is_ok()
    };
    assert!(check(&v, true, false, false));
    assert!(!check(&v, false, false, false));
    assert!(!check(&v, true, true, false));
    v["mode"] = json!("limit");
    assert!(!check(&v, true, false, false));
    assert!(check(&v, false, false, true));
    v["version"] = json!(Uuid::nil());
    assert!(!check(&v, true, false, true));
}
