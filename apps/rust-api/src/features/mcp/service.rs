use super::repo;
use crate::*;
pub(crate) async fn find(
    mut a: Actor,
    q: &str,
    folder: Option<Uuid>,
    ai: bool,
    limit: Option<i64>,
    offset: i64,
    keyword: Option<String>,
) -> Result<Vec<Value>> {
    let key = keyword.map(|k| {
        k.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    });
    if key
        .as_ref()
        .is_some_and(|k| k.is_empty() || k.encode_utf16().count() > 80)
        || (q.trim().is_empty() && key.is_none())
        || q.encode_utf16().count() > 200
        || offset < 0
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    let rows = repo::search()
        .bind(a.space)
        .bind(a.uid)
        .bind(ai)
        .bind(q.trim())
        .bind(folder)
        .bind(limit)
        .bind(offset)
        .bind(key)
        .fetch_all(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(rows)
}
