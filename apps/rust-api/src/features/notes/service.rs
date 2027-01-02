use super::repo;
use crate::{Actor, Code, Deserialize, Error, Result, Uuid, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Note {
    pub(super) title: String,
    pub(super) body: String,
    pub(super) source_url: Option<String>,
    pub(super) expected_updated_at: Option<String>,
}
impl Note {
    pub(super) fn validate(&self, editing: bool) -> Result<()> {
        if self.title.trim().is_empty()
            || self.body.trim().is_empty()
            || self.title.trim().encode_utf16().count() > 160
            || self.body.trim().encode_utf16().count() > 12000
            || self.expected_updated_at.is_some() != editing
        {
            return Err(Error(Code::BAD_REQUEST));
        }
        if let Some(v) = self.source_url.as_deref().filter(|s| !s.is_empty()) {
            if v.encode_utf16().count() > 2048
                || !reqwest::Url::parse(v).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
            {
                return Err(Error(Code::BAD_REQUEST));
            }
        }
        Ok(())
    }
}

pub(super) async fn search(
    a: &mut Actor,
    q: &str,
    file: Option<Uuid>,
    folder: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Value>> {
    repo::mcp(a, q, file, folder, limit).await
}

pub(super) async fn web(
    a: &mut Actor,
    file: Option<Uuid>,
    note: Option<Uuid>,
) -> Result<Vec<Value>> {
    repo::web(a, file, note).await
}

pub(super) async fn save(mut a: Actor, id: Uuid, q: Note) -> Result<Uuid> {
    q.validate(false)?;
    let note = repo::save(&mut a, id, q).await?;
    a.tx.commit().await?;
    Ok(note)
}

pub(super) async fn edit(mut a: Actor, id: Uuid, q: Note) -> Result<()> {
    q.validate(true)?;
    let changed = repo::edit(&mut a, id, q).await?;
    if changed != 1 {
        return Err(Error(Code::CONFLICT));
    }
    a.tx.commit().await?;
    Ok(())
}

pub(super) async fn remove(mut a: Actor, id: Uuid) -> Result<()> {
    let changed = repo::remove(&mut a, id).await?;
    if changed != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    a.tx.commit().await?;
    Ok(())
}

pub(super) async fn picture(mut a: Actor, note: Uuid) -> Result<Option<String>> {
    let picture = repo::picture(&mut a, note).await?;
    a.tx.commit().await?;
    Ok(picture)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_limits_use_utf16_and_preserve_edit_preconditions() {
        let mut note = Note {
            title: "😀".repeat(80),
            body: "가".repeat(12000),
            source_url: Some("https://example.invalid".into()),
            expected_updated_at: None,
        };
        assert!(note.validate(false).is_ok());
        assert!(note.validate(true).is_err());
        note.expected_updated_at = Some("2027-01-02T00:00:00.000Z".into());
        assert!(note.validate(true).is_ok());
        assert!(note.validate(false).is_err());
        note.title.push('a');
        assert!(note.validate(true).is_err());
        note.title = "Title".into();
        note.body.push('a');
        assert!(note.validate(true).is_err());
        note.body = "Body".into();
        note.source_url = Some("file:///tmp/test".into());
        assert!(note.validate(true).is_err());
    }
}
