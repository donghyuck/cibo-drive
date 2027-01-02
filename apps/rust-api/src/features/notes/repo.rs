use super::service::Note;
use crate::*;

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
    let sql = concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("mcp.sql")
    );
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
    let sql = concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("web.sql")
    );
    Ok(sqlx::query_scalar(sql)
        .bind(a.space)
        .bind(a.uid)
        .bind(WEB_AI_FILTER)
        .bind(file)
        .bind(note)
        .fetch_all(&mut *a.tx)
        .await?)
}

pub(super) async fn save(a: &mut Actor, id: Uuid, q: Note) -> Result<Uuid> {
    let note: Uuid = sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"
        INSERT INTO document_note(file_id,author_id,title,body,source_url)
        SELECT f.artcl_idntfr,$2,$5,$6,nullif($7::text,'') FROM tree f
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL AND m.team_role_cd IN ('admin','editor')
        RETURNING id"))
        .bind(a.space).bind(a.uid).bind(false).bind(id).bind(q.title.trim()).bind(q.body.trim())
        .bind(q.source_url).fetch_one(&mut *a.tx).await?;
    Ok(note)
}

pub(super) async fn edit(a: &mut Actor, id: Uuid, q: Note) -> Result<u64> {
    let changed = sqlx::query(concat!(include_str!("../../platform/sql/tree.sql"),"
        UPDATE document_note d SET title=$5,body=$6,source_url=nullif($7::text,''),updated_at=clock_timestamp()
        FROM tree f,doc_space_acs_authrt m WHERE d.file_id=f.artcl_idntfr AND d.id=$4
        AND m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$2))
        AND to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')=$8"))
        .bind(a.space).bind(a.uid).bind(false).bind(id).bind(q.title.trim()).bind(q.body.trim())
        .bind(q.source_url).bind(q.expected_updated_at).execute(&mut *a.tx).await?;
    Ok(changed.rows_affected())
}

pub(super) async fn remove(a: &mut Actor, id: Uuid) -> Result<u64> {
    let changed = sqlx::query(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "
        DELETE FROM document_note d USING tree f,doc_space_acs_authrt m
        WHERE d.file_id=f.artcl_idntfr AND d.id=$4 AND m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2
        AND (m.team_role_cd='admin' OR (m.team_role_cd='editor' AND d.author_id=$2))"
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(id)
    .execute(&mut *a.tx)
    .await?;
    Ok(changed.rows_affected())
}

pub(super) async fn picture(a: &mut Actor, note: Uuid) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT u.prfl_img_url FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr JOIN user_acnt u ON u.acnt_idntfr=d.author_id WHERE f.s3_objt_key IS NOT NULL AND d.id=$4")).bind(a.space).bind(a.uid).bind(WEB_AI_FILTER).bind(note).fetch_one(&mut *a.tx).await
}
