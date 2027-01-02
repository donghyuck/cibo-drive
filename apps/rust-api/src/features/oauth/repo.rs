use crate::platform::statements::{Rows, Statement};
use crate::*;

pub(super) fn exchange<'q>() -> Rows<'q, ExchangeRow> {
    sqlx::query_as(include_str!("sql/rotate.sql"))
}

pub(super) type ExchangeRow = (Uuid, bool, bool, bool, Option<Vec<String>>);

pub(super) fn revoke_token<'q>() -> Statement<'q> {
    sqlx::query("DELETE FROM mcp_acs_tkn t USING mcp_rfrsh_tkn_hstry h WHERE h.rfrsh_tkn_sha256=$1 AND t.tkn_idntfr=h.tkn_idntfr AND t.oauth_rsrc_url=$2 AND t.oauth_clnt_id=$3 AND t.rfrsh_expry_dt>now()")
}

pub(super) fn remember_refresh<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO mcp_rfrsh_tkn_hstry(rfrsh_tkn_sha256,tkn_idntfr) VALUES ($1,$2)")
}

pub(super) fn lock_tokens<'q>() -> Statement<'q> {
    sqlx::query("SELECT pg_advisory_xact_lock(73041,hashtext($1))")
}

pub(super) fn verify_grant<'q>() -> Statement<'q> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND (NOT $3 OR team_role_cd IN ('admin','editor')) FOR SHARE")
}

pub(super) async fn prune_tokens(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query(
        "DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND coalesce(rfrsh_expry_dt,expry_dt)<=now()",
    )
    .bind(uid)
    .execute(db)
    .await
}

pub(super) async fn token_count(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT count(*) FROM mcp_acs_tkn WHERE acnt_idntfr=$1")
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) fn issue_token<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,expry_dt,oauth_rsrc_url,oauth_redirect_url,pkce_challenge,oauth_clnt_id,wrt_aprv_yn,edit_aprv_yn,trash_aprv_yn,original_read_yn,personal_mail_yn,service_scopes,personal_naver_yn) VALUES($1,$2,$8,$3,now()+interval '3 minutes',$4,$5,$6,$7,$9,$10,$11,$12,$13,$14,$15)")
}
