use super::repo;
use crate::*;
use cloud_auth::bad;
use std::collections::BTreeSet;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    pub(super) storage_id: i32,
    pub(super) read: bool,
    pub(super) create: bool,
    pub(super) update: bool,
    pub(super) delete: bool,
}

pub(super) fn grants(items: &[Grant]) -> Result<bool> {
    let mut ids = BTreeSet::new();
    if items.len() > 256
        || items.iter().any(|g| {
            g.storage_id <= 0
                || !ids.insert(g.storage_id)
                || !g.read && (g.create || g.update || g.delete)
        })
    {
        return Err(bad());
    }
    Ok(items.iter().any(|g| g.create || g.update || g.delete))
}
pub(super) async fn assign(tx: &mut Tx, id: Uuid, space: i32, items: &[Grant]) -> Result<()> {
    repo::clear_permissions(tx, id, space).await?;
    for g in items {
        repo::verify_storage(tx, params!(g.storage_id, space))
            .await?
            .ok_or_else(bad)?;
        if g.read {
            repo::add_permission(
                tx,
                params!(id, space, g.storage_id, g.create, g.update, g.delete),
            )
            .await?;
        }
    }
    Ok(())
}

pub(super) fn conflict() -> Error {
    Error(Code::CONFLICT)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Team {
    space_id: i32,
    role: String,
    purge: bool,
    access: bool,
    drive_permissions: Vec<Grant>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    role: String,
    status: String,
    access: bool,
    purge: Option<bool>,
    team_role: Option<String>,
    drive_permissions: Option<Vec<Grant>>,
    additional_spaces: Option<Vec<Team>>,
}
pub(super) async fn edit(mut a: management::Account, id: Uuid, v: Value) -> Result<()> {
    if ["teamRole", "drivePermissions", "additionalSpaces", "purge"]
        .iter()
        .any(|k| v.get(k).is_some_and(Value::is_null))
    {
        return Err(bad());
    }
    let s: Settings = serde_json::from_value(v).map_err(|_| bad())?;
    let valid = |role: &str| matches!(role, "admin" | "viewer" | "editor");
    if !valid(&s.role)
        || s.team_role.as_deref().is_some_and(|r| !valid(r))
        || !matches!(s.status.as_str(), "pending" | "active" | "suspended")
    {
        return Err(bad());
    }
    let default: i32 = repo::default_space(&mut a.tx, id).await?.unwrap_or(1);
    let mut spaces = BTreeSet::from([default]);
    for team in s.additional_spaces.iter().flatten() {
        if !spaces.insert(team.space_id)
            || team.space_id <= 0
            || spaces.len() > 51
            || !valid(&team.role)
            || grants(&team.drive_permissions)? && team.role == "viewer"
        {
            return Err(bad());
        }
    }
    for space in spaces {
        repo::lock_space(&mut a.tx, space).await?.ok_or_else(bad)?;
    }
    let subject: String = repo::subject(&mut a.tx, id).await?;
    if subject == login::master() && (s.role != "admin" || s.status != "active") {
        return Err(bad());
    }
    let membership: Option<(i32, bool, bool)> = repo::membership(&mut a.tx, id).await?;
    if membership.map_or(1, |m| m.0) != default {
        return Err(conflict());
    }
    let writes = if let Some(ref items) = s.drive_permissions {
        Some(grants(items)?)
    } else {
        membership.filter(|m| m.1).map(|m| m.2)
    };
    let role = s
        .team_role
        .as_deref()
        .unwrap_or(if s.role == "admin" || writes.is_none() {
            &s.role
        } else if writes == Some(true) {
            "editor"
        } else {
            "viewer"
        });
    if role == "viewer" && writes == Some(true) {
        return Err(bad());
    }
    repo::update_identity(&mut a.tx, params!(id, s.status, s.role.as_str())).await?;
    if s.access {
        let n = repo::update_membership(
            &mut a.tx,
            params!(
                id,
                role,
                s.team_role.is_some(),
                s.purge,
                s.drive_permissions.is_some()
            ),
        )
        .await?;
        if n.rows_affected() != 1 {
            return Err(conflict());
        }
        if let Some(ref items) = s.drive_permissions {
            assign(&mut a.tx, id, default, items).await?
        }
    } else {
        repo::clear_memberships(&mut a.tx, id).await?;
    }
    if let Some(other) = s.additional_spaces {
        for team in other {
            if !team.access {
                repo::remove_membership(&mut a.tx, params!(id, team.space_id)).await?;
                continue;
            }
            let n = repo::change_role(&mut a.tx, params!(id, team.space_id, team.role, team.purge))
                .await?;
            if n.rows_affected() != 1 {
                return Err(conflict());
            }
            assign(&mut a.tx, id, team.space_id, &team.drive_permissions).await?;
        }
        repo::set_default(&mut a.tx, id).await?;
    }
    repo::record_change(&mut a.tx, a.uid, id).await?;
    a.tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grant(storage_id: i32, read: bool, create: bool) -> Grant {
        Grant {
            storage_id,
            read,
            create,
            update: false,
            delete: false,
        }
    }
    #[test]
    fn storage_grants_reject_duplicates_and_write_without_read() {
        assert!(matches!(grants(&[grant(1, true, false)]), Ok(false)));
        assert!(matches!(grants(&[grant(1, true, true)]), Ok(true)));
        assert!(grants(&[grant(1, false, true)]).is_err());
        assert!(grants(&[grant(1, true, false), grant(1, true, true)]).is_err());
    }
}
