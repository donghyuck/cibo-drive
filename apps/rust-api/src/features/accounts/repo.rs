use crate::platform::statements::Params;
use crate::*;

pub(super) async fn remove_mail(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM personal_mail_connection WHERE id=$1 AND account_id=$2")
        .bind(id)
        .bind(uid)
        .execute(db)
        .await
}

pub(super) async fn available_tokens(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('id',tkn_idntfr,'name',tkn_nm,
         'issued_at',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
         'companyOnly',(doc_space_idntfr IS NULL OR doc_space_idntfr IS DISTINCT FROM $2) AND NOT personal_naver_yn)
       FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND (doc_space_idntfr=$2 OR personal_mail_yn)
       AND (service_scopes IS NULL OR 'mail:send'=ANY(service_scopes)) AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex') AND oauth_rsrc_url=$3
       AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now() ORDER BY reg_dt DESC",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn svn_connections(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(
        "SELECT jsonb_build_object('id',id,'address',address,'username',username)
      FROM personal_svn_connection WHERE account_id=$1 ORDER BY address,username",
    )
    .bind(uid)
    .fetch_all(db)
    .await
}

pub(super) async fn create_session(
    db: &PgPool,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr,prfl_img_url)
 SELECT $1,a.acnt_idntfr,now()+interval '8 hours',m.doc_space_idntfr,a.prfl_img_url FROM user_acnt a
 LEFT JOIN doc_space_acs_authrt m ON a.acnt_idntfr=m.acnt_idntfr AND m.default_yn
 WHERE a.oidc_issuer='https://accounts.google.com' AND a.oidc_subject=$2 AND a.acnt_stts_cd='active' AND a.withdraw_until IS NULL",params.0)
        .execute(db)
        .await
}

pub(super) async fn session_owner(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Option<Uuid>> {
    sqlx::query_scalar_with(
        "SELECT acnt_idntfr FROM lgn_ssn WHERE ssn_tkn_sha256=$1 AND expry_dt>now()",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn lock_accounts(
    db: &mut sqlx::PgConnection,
    caller: Uuid,
    id: Uuid,
) -> sqlx::Result<Vec<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_idntfr IN ($1,$2) ORDER BY acnt_idntfr FOR UPDATE")
        .bind(caller)
        .bind(id)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_session(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM user_acnt a JOIN lgn_ssn s USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND a.acnt_idntfr=$2 AND a.acnt_stts_cd='active' AND (NOT $3 OR a.role_cd='admin') AND ($4::text IS NULL OR $4=coalesce(s.active_space_idntfr,0)::text)",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn verify_identity(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM user_acnt WHERE acnt_idntfr=$1 AND user_eml_addr=$2 AND oidc_issuer='https://accounts.google.com' AND oidc_subject<>$3 AND role_cd<>'admin' AND NOT EXISTS(SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND team_role_cd='admin')",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn schedule_deletion(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<String> {
    sqlx::query_scalar(r#"UPDATE user_acnt SET acnt_stts_cd='suspended',role_cd='viewer',withdraw_until=now()+interval '720 hours' WHERE acnt_idntfr=$1 RETURNING to_char(withdraw_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#)
        .bind(id)
        .fetch_one(db)
        .await
}

pub(super) async fn clear_permissions(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM team_drive_permission WHERE account_id=$1 AND space_id=$2")
        .bind(id)
        .bind(space)
        .execute(db)
        .await
}

pub(super) async fn verify_storage(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM object_storage s JOIN doc_artcl r ON r.storage_id=s.storage_id AND r.doc_space_idntfr=s.owner_space_idntfr AND r.up_artcl_idntfr IS NULL AND r.del_grp_idntfr IS NULL WHERE s.storage_id=$1 AND s.owner_space_idntfr=$2",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn add_permission(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete) VALUES($1,$2,$3,true,$4,$5,$6)",params.0)
        .execute(db)
        .await
}

pub(super) async fn default_space(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<Option<i32>> {
    sqlx::query_scalar(
        "SELECT doc_space_idntfr FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn",
    )
    .bind(id)
    .fetch_optional(db)
    .await
}

pub(super) async fn lock_space(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn subject(db: &mut sqlx::PgConnection, id: Uuid) -> sqlx::Result<String> {
    sqlx::query_scalar("SELECT oidc_subject FROM user_acnt WHERE acnt_idntfr=$1 AND withdraw_until IS NULL AND oidc_issuer<>'urn:cibo:closed' FOR UPDATE")
        .bind(id)
        .fetch_one(db)
        .await
}

pub(super) async fn membership(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<Option<(i32, bool, bool)>> {
    sqlx::query_as("SELECT doc_space_idntfr,root_acl_enabled,EXISTS(SELECT FROM team_drive_permission WHERE account_id=$1 AND space_id=m.doc_space_idntfr AND (can_create OR can_update OR can_delete)) FROM doc_space_acs_authrt m WHERE acnt_idntfr=$1 AND default_yn")
        .bind(id)
        .fetch_optional(db)
        .await
}

pub(super) async fn update_identity(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE user_acnt SET acnt_stts_cd=$2,role_cd=$3 WHERE acnt_idntfr=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn update_membership(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_space_acs_authrt SET team_role_cd=$2,trash_purge_yn=CASE WHEN doc_space_idntfr=1 OR $3 THEN coalesce($4,trash_purge_yn) ELSE trash_purge_yn END,root_acl_enabled=root_acl_enabled OR $5 WHERE acnt_idntfr=$1 AND default_yn",params.0)
        .execute(db)
        .await
}

pub(super) async fn clear_memberships(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn remove_membership(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn change_role(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_space_acs_authrt SET team_role_cd=$3,trash_purge_yn=$4,root_acl_enabled=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2",params.0)
        .execute(db)
        .await
}

pub(super) async fn set_default(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE doc_space_acs_authrt SET default_yn=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=(SELECT min(doc_space_idntfr) FROM doc_space_acs_authrt WHERE acnt_idntfr=$1) AND NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn)")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn record_change(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'account.update',$2)")
        .bind(uid)
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn disconnect(tx: &mut Tx, id: Uuid) -> Result<()> {
    for query in [
        "DELETE FROM lgn_ssn WHERE acnt_idntfr=$1",
        "DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1",
        "DELETE FROM personal_drive_oauth WHERE account_id=$1",
        "DELETE FROM team_invite WHERE issuer=$1 OR recipient=$1",
        "UPDATE ai_folder_policy SET chatgpt_reader=NULL WHERE chatgpt_reader=$1",
        "DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1",
    ] {
        sqlx::query(query).bind(id).execute(&mut **tx).await?;
    }
    Ok(())
}
pub(super) async fn purge(tx: &mut Tx, id: Uuid) -> Result<()> {
    disconnect(tx, id).await?;
    for table in [
        "personal_drive_connection",
        "personal_mail_connection",
        "personal_svn_connection",
        "gitlab_connection",
    ] {
        sqlx::query(&format!("DELETE FROM {table} WHERE account_id=$1"))
            .bind(id)
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("SAVEPOINT remove_account")
        .execute(&mut **tx)
        .await?;
    if let Err(e) = sqlx::query("DELETE FROM user_acnt WHERE acnt_idntfr=$1")
        .bind(id)
        .execute(&mut **tx)
        .await
    {
        if !e
            .as_database_error()
            .is_some_and(|e| e.is_foreign_key_violation())
        {
            return Err(e.into());
        }
        sqlx::query("ROLLBACK TO SAVEPOINT remove_account")
            .execute(&mut **tx)
            .await?;
        sqlx::query("UPDATE user_acnt SET oidc_issuer='urn:cibo:closed',oidc_subject=gen_random_uuid()::text,user_eml_addr='deleted-'||gen_random_uuid()::text||'@example.invalid',prfl_img_url=NULL,acnt_stts_cd='suspended',role_cd='viewer',onboarding_seen_at=NULL,withdraw_until=NULL WHERE acnt_idntfr=$1").bind(id).execute(&mut **tx).await?;
    }
    sqlx::query("RELEASE SAVEPOINT remove_account")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

const RETURN_FIELDS: &str = " RETURNING jsonb_build_object(
  'id',id,'provider',provider,'address',address,'mcpEnabled',mcp_enabled,
  'attachmentEnabled',attachment_enabled,'sendEnabled',send_enabled,
  'chatSendEnabled',chat_send_token_id IS NOT NULL,'chatSendTokenId',chat_send_token_id,
  'driveAttachmentEnabled',drive_attachment_enabled)";

fn grant_update(field: &str) -> String {
    let statement = match field {
        "chat-send" => "UPDATE personal_mail_connection SET chat_send_token_id=$3,
           send_version=CASE WHEN chat_send_token_id IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE send_version END
           WHERE id=$1 AND account_id=$2 AND ($3::uuid IS NULL OR (mcp_enabled AND send_enabled AND EXISTS(
           SELECT 1 FROM mcp_acs_tkn WHERE tkn_idntfr=$3 AND acnt_idntfr=$2
           AND (doc_space_idntfr=$4 OR (personal_mail_yn AND (personal_mail_connection.provider='bizbee'
             OR (personal_naver_yn AND doc_space_idntfr IS NULL))))
           AND (service_scopes IS NULL OR 'mail:send'=ANY(service_scopes)) AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex')
           AND oauth_rsrc_url=$5 AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now())))",
        "send" => "UPDATE personal_mail_connection SET send_enabled=$3,
           chat_send_token_id=CASE WHEN $3 THEN chat_send_token_id ELSE NULL END,
           drive_attachment_enabled=drive_attachment_enabled AND $3,send_version=gen_random_uuid()
           WHERE id=$1 AND account_id=$2 AND (NOT $3 OR mcp_enabled)",
        "attachments" => "UPDATE personal_mail_connection SET attachment_enabled=$3
           WHERE id=$1 AND account_id=$2 AND mcp_enabled",
        "drive-attachments" => "UPDATE personal_mail_connection SET drive_attachment_enabled=$3,
           drive_attachment_version=CASE WHEN drive_attachment_enabled IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE drive_attachment_version END
           WHERE id=$1 AND account_id=$2 AND (NOT $3 OR (mcp_enabled AND send_enabled))",
        _ => "UPDATE personal_mail_connection SET mcp_enabled=$3,send_enabled=send_enabled AND $3,
           chat_send_token_id=CASE WHEN $3 THEN chat_send_token_id ELSE NULL END,
           drive_attachment_enabled=drive_attachment_enabled AND $3,send_version=gen_random_uuid(),
           attachment_enabled=attachment_enabled AND $3 WHERE id=$1 AND account_id=$2",
    };
    format!("{statement}{RETURN_FIELDS}")
}

pub(super) async fn toggle(
    a: &mut Actor,
    field: &str,
    id: Uuid,
    args: Value,
) -> Result<Option<Value>> {
    let sql = grant_update(field);
    let query = sqlx::query_scalar::<_, Value>(&sql).bind(id).bind(a.uid);
    let bound = if field == "chat-send" {
        let token = match args.get("tokenId") {
            Some(Value::Null) => None,
            Some(v) => Some(records::id(v)?),
            None => return Err(Error(Code::BAD_REQUEST)),
        };
        query
            .bind(token)
            .bind(a.space)
            .bind(format!("{}/api/mcp", cloud_auth::origin()))
    } else {
        query.bind(args["enabled"].as_bool().ok_or(Error(Code::BAD_REQUEST))?)
    };
    Ok(bound.fetch_optional(&mut *a.tx).await?)
}
