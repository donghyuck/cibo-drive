use crate::platform::statements::Params;
use crate::*;

pub(super) async fn drive_grant(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Option<Uuid>> {
    sqlx::query_scalar_with("SELECT p.drive_attachment_version FROM personal_mail_connection p JOIN mcp_acs_tkn t ON p.account_id=t.acnt_idntfr
         WHERE p.account_id=$1 AND p.id=$2 AND t.tkn_idntfr=$3 AND t.doc_space_idntfr=$4 AND t.expry_dt>clock_timestamp()
         AND t.pkce_challenge IS NULL AND t.original_read_yn AND p.drive_attachment_enabled
         AND (t.service_scopes IS NULL OR 'mail:draft'=ANY(t.service_scopes))",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn attachment(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<AttachmentRow>> {
    sqlx::query_as_with(concat!(include_str!("../../platform/sql/tree.sql"),
        "SELECT t.artcl_idntfr,t.artcl_nm,t.path,t.file_sz::bigint,t.cn_ver_no,t.s3_objt_key,t.storage_id,d.file_sha256
        FROM tree t JOIN doc_artcl d USING(artcl_idntfr) WHERE t.artcl_idntfr=ANY($4) AND t.s3_objt_key IS NOT NULL ORDER BY t.artcl_idntfr"),params.0)
        .fetch_all(db)
        .await
}

pub(super) type AttachmentRow = (
    Uuid,
    String,
    Vec<String>,
    i64,
    i32,
    Uuid,
    i32,
    Option<String>,
);

pub(super) async fn transport(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<(String, String, String)>> {
    sqlx::query_as_with("SELECT p.provider,p.address,p.sealed_password FROM personal_mail_connection p JOIN user_acnt a ON p.account_id=a.acnt_idntfr
        WHERE p.id=$1 AND p.account_id=$2 AND p.send_version=$3 AND p.send_enabled AND p.mcp_enabled AND a.acnt_stts_cd='active' FOR SHARE OF p,a",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn review_account(
    db: &PgPool,
    params: Params<1>,
) -> sqlx::Result<Vec<ReviewAccountRow>> {
    sqlx::query_as_with("SELECT m.account_id,m.id,m.address,m.sealed_password FROM personal_mail_connection m JOIN user_acnt a ON a.acnt_idntfr=m.account_id WHERE a.oidc_subject=$1 AND a.acnt_stts_cd='active' AND m.address='dhson@podosw.com' AND m.provider='bizbee' AND m.send_enabled AND m.mcp_enabled LIMIT 2",params.0)
        .fetch_all(db)
        .await
}

pub(super) type ReviewAccountRow = (Uuid, Uuid, String, String);

pub(super) async fn token(
    db: &mut sqlx::PgConnection,
    digest: &str,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Uuid> {
    sqlx::query_scalar("SELECT tkn_idntfr FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0) AND expry_dt>now() AND pkce_challenge IS NULL")
        .bind(digest)
        .bind(uid)
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn account(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<Option<AccountRow>> {
    sqlx::query_as("SELECT p.provider,p.address,p.send_version,EXISTS(SELECT FROM personal_mail_connection o WHERE o.account_id=p.account_id AND o.id<>p.id AND o.provider=p.provider AND o.mcp_enabled)
     FROM personal_mail_connection p WHERE p.account_id=$1 AND p.id=$2 AND p.mcp_enabled AND p.send_enabled")
        .bind(uid)
        .bind(id)
        .fetch_optional(db)
        .await
}

pub(super) type AccountRow = (String, String, Uuid, bool);

pub(super) async fn current_time(db: &mut sqlx::PgConnection) -> sqlx::Result<(String, String)> {
    sqlx::query_as("SELECT to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),to_char(t AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD HH24:MI:SS')||' KST' FROM (SELECT clock_timestamp()+interval '30 min' t) d")
        .fetch_one(db)
        .await
}

pub(super) async fn chat_enabled(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with("SELECT EXISTS(SELECT FROM personal_mail_connection p JOIN mcp_acs_tkn t ON t.tkn_idntfr=p.chat_send_token_id
       WHERE p.id=$1 AND p.account_id=$2 AND p.send_enabled AND p.mcp_enabled AND t.acnt_idntfr=$2 AND t.doc_space_idntfr IS NOT DISTINCT FROM NULLIF($3,0)
       AND t.tkn_sha256=$4 AND t.oauth_clnt_id IN ('cibo-chatgpt','cibo-codex') AND t.oauth_rsrc_url=$5
       AND (t.service_scopes IS NULL OR 'mail:send'=ANY(t.service_scopes)) AND t.expry_dt>now() AND t.pkce_challenge IS NULL)",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn mailbox_grant(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar_with("SELECT p.xmin::text FROM personal_mail_connection p JOIN user_acnt u ON u.acnt_idntfr=p.account_id
      WHERE p.id=$1 AND p.account_id=$2 AND u.acnt_stts_cd='active'
      AND (NOT $3 OR p.attachment_enabled) AND (NOT $4 OR (p.mcp_enabled AND EXISTS (
       SELECT FROM mcp_acs_tkn t LEFT JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.acnt_idntfr=$2
       AND (t.service_scopes IS NULL OR 'mail:read'=ANY(t.service_scopes))
       AND t.tkn_sha256=$5 AND ((t.doc_space_idntfr=$6 AND m.acnt_idntfr IS NOT NULL AND $6<>0) OR ($6=0 AND t.personal_mail_yn AND (p.provider='bizbee' OR (t.personal_naver_yn AND t.doc_space_idntfr IS NULL AND p.provider='naver')))) AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn mailbox(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<(String, String, String)> {
    sqlx::query_as_with("SELECT provider,address,sealed_password FROM personal_mail_connection WHERE id=$1 AND account_id=$2",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn register_mailbox(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("INSERT INTO personal_mail_connection(id,account_id,provider,address,sealed_password) VALUES($1,$2,$3,$4,$5)
        RETURNING jsonb_build_object('id',id,'provider',provider,'address',address,'mcpEnabled',mcp_enabled,'attachmentEnabled',attachment_enabled,
        'sendEnabled',send_enabled,'chatSendEnabled',chat_send_token_id IS NOT NULL,'chatSendTokenId',chat_send_token_id,'driveAttachmentEnabled',drive_attachment_enabled)",params.0)
        .fetch_one(db)
        .await
}
