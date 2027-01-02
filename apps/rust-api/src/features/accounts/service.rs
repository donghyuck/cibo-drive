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
        repo::verify_storage()
            .bind(g.storage_id)
            .bind(space)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(bad)?;
        if g.read {
            repo::add_permission()
                .bind(id)
                .bind(space)
                .bind(g.storage_id)
                .bind(g.create)
                .bind(g.update)
                .bind(g.delete)
                .execute(&mut **tx)
                .await?;
        }
    }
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
