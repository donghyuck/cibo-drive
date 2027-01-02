use super::*;

// tree.sql parameter 3 enforces AI exclusions in addition to user read access.
const WEB_AI_FILTER: bool = false;
const MCP_AI_FILTER: bool = true;

pub(super) async fn mcp(
    a: &mut Actor,
    q: &str,
    file: Option<Uuid>,
    folder: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Value>> {
    let sql = concat!(include_str!("../tree.sql"), include_str!("mcp.sql"));
    Ok(sqlx::query_scalar(sql)
        .bind(a.space)
        .bind(a.uid)
        .bind(MCP_AI_FILTER)
        .bind(q)
        .bind(file)
        .bind(folder)
        .bind(limit)
        .bind(cloud_auth::origin())
        .fetch_all(&mut *a.tx)
        .await?)
}

pub(super) async fn web(
    a: &mut Actor,
    file: Option<Uuid>,
    note: Option<Uuid>,
) -> Result<Vec<Value>> {
    let sql = concat!(include_str!("../tree.sql"), include_str!("web.sql"));
    Ok(sqlx::query_scalar(sql)
        .bind(a.space)
        .bind(a.uid)
        .bind(WEB_AI_FILTER)
        .bind(file)
        .bind(note)
        .fetch_all(&mut *a.tx)
        .await?)
}
