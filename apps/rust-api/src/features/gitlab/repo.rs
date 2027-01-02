use crate::platform::statements::Params;
use crate::*;

pub(super) async fn project_access(
    db: &mut sqlx::PgConnection,
    binding: Uuid,
    uid: Uuid,
    space: i32,
    ai: bool,
    digest: &str,
) -> sqlx::Result<Option<ProjectAccessRow>> {
    sqlx::query_as("SELECT p.project_id,p.project_path,c.sealed_token,c.origin,c.id,c.user_id FROM gitlab_project p JOIN gitlab_connection c ON p.connection_id=c.id
         WHERE p.id=$1 AND c.account_id=$2 AND (p.space_id=NULLIF($3,0) OR p.space_id IS NULL)
         AND (NOT $4 OR (p.review_enabled AND EXISTS (
           SELECT FROM mcp_acs_tkn t WHERE t.tkn_sha256=$5 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0)
           AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))")
        .bind(binding)
        .bind(uid)
        .bind(space)
        .bind(ai)
        .bind(digest)
        .fetch_optional(db)
        .await
}

pub(super) type ProjectAccessRow = (i64, String, String, String, Uuid, i64);

pub(super) async fn verify_project(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM gitlab_project p JOIN gitlab_connection c ON p.connection_id=c.id WHERE p.id=$1 AND c.account_id=$2 AND (p.space_id=NULLIF($3,0) OR p.space_id IS NULL) AND p.project_id=$4 AND c.sealed_token=$5 AND c.origin=$6 FOR SHARE OF c,p",params.0)
        .fetch_one(db)
        .await
}
