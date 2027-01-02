use crate::platform::statements::Params;
use crate::*;

pub(super) async fn app_grant(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM mcp_acs_tkn t JOIN user_acnt u USING(acnt_idntfr) WHERE t.tkn_sha256=$1 AND t.acnt_idntfr=$2 AND u.acnt_stts_cd='active' AND t.oauth_clnt_id='cibo-chatgpt' AND t.doc_space_idntfr IS NULL AND t.pkce_challenge IS NULL AND t.expry_dt>clock_timestamp() AND 'storage:read'=ANY(t.service_scopes) AND (NOT $3 OR 'storage:write'=ANY(t.service_scopes))",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn app_folders(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<Vec<AppFoldersRow>> {
    sqlx::query_as("SELECT id,sealed_token,root_id,root_name FROM personal_drive_connection WHERE account_id=$1 AND provider='google' AND NOT reauth_required AND root_id IS NOT NULL ORDER BY created_at,id")
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) type AppFoldersRow = (Uuid, String, String, Option<String>);

pub(super) async fn lock_app(db: &mut sqlx::PgConnection, params: Params<1>) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,857130))",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn roots(db: &mut sqlx::PgConnection, params: Params<2>) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("SELECT CASE WHEN root_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots END FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='google' FOR UPDATE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn list_bindings(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('id',b.id,'root',b.root_id,'folderId',b.folder_id,'directory',b.directory,'address',s.address,'folderName',b.mcp_review_label,'reviewEnabled',b.mcp_review_label IS NOT NULL,'historyEnabled',b.mcp_history,'wbsFile',b.mcp_wbs_file) FROM google_svn_binding b JOIN personal_svn_connection s ON s.id=b.svn_id WHERE b.drive_id=$1 AND s.account_id=$2 AND b.root_id=ANY($3) ORDER BY b.root_id,b.directory,b.id",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_binding(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM google_svn_binding WHERE drive_id=$1 AND (folder_id=ANY($2) OR $3=ANY(ancestors))",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn insert_binding(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("INSERT INTO google_svn_binding(drive_id,root_id,folder_id,ancestors,svn_id,directory) VALUES ($1,$2,$3,$4,$5,$6) RETURNING jsonb_build_object('id',id,'folderId',folder_id,'address',(SELECT address FROM personal_svn_connection WHERE id=$5),'ignore','[]'::jsonb,'generation',sync_state->>'generation','reviewEnabled',false,'path',directory,'checkedAt',checked_at)",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_binding(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn remove_binding(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("DELETE FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3 AND (commit_log->0 IS NULL OR commit_log->0->>'revision' IS NOT NULL)",params.0)
        .execute(db)
        .await
}

pub(super) async fn binding(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<(String, bool, Value)> {
    sqlx::query_as_with("SELECT folder_id,mcp_review_label IS NOT NULL,sync_state FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3 FOR UPDATE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn set_path(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    label: Option<String>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE google_svn_binding SET mcp_review_label=$2,mcp_history=(mcp_history AND $2::text IS NOT NULL),mcp_wbs_file=CASE WHEN $2::text IS NULL THEN NULL ELSE mcp_wbs_file END WHERE id=$1")
        .bind(id)
        .bind(label)
        .execute(db)
        .await
}

pub(super) async fn set_options(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE google_svn_binding SET sync_state=$2 WHERE id=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn set_permissions(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE google_svn_binding SET mcp_history=$2 WHERE id=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn set_baseline(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE google_svn_binding SET mcp_wbs_file=$2 WHERE id=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn commit_log(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with(
        "SELECT commit_log FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND id=$3",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn lock_permissions(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn permission(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<PermissionRow> {
    sqlx::query_as_with("SELECT b.folder_id,b.directory,b.svn_id,b.sync_state,s.address,s.username FROM google_svn_binding b JOIN personal_svn_connection s ON b.svn_id=s.id WHERE b.drive_id=$1 AND b.root_id=$2 AND b.id=$3 AND s.account_id=$4 FOR UPDATE OF b FOR SHARE OF s",params.0)
        .fetch_one(db)
        .await
}

pub(super) type PermissionRow = (String, String, Uuid, Value, String, String);

pub(super) async fn save_permission(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE google_svn_binding SET sync_state=$1,checked_at=NULL WHERE id=$2",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn bound_folder(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT EXISTS(SELECT FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2)",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn save_roots(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE personal_drive_connection SET root_id=$2,root_name=$3,additional_roots=$4 WHERE id=$1 AND account_id=$5",params.0)
        .execute(db)
        .await
}

pub(super) async fn connections(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("../../platform/sql/connections.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn protected_folders(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar_with("SELECT x->>'id' FROM personal_drive_connection d CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(jsonb_build_object('id',d.root_id))||d.additional_roots) AS x WHERE d.account_id=$1 AND d.provider='onedrive' AND d.provider_identity_hash=$2 AND x->>'id' IS NOT NULL",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn import_file(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(include_str!("sql/remember-trash.sql"), params.0)
        .execute(db)
        .await
}

pub(super) async fn lock_connection(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,857129))",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn trash_item(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<TrashItemRow>> {
    sqlx::query_as_with(include_str!("sql/recent-trash.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) type TrashItemRow = (Uuid, String, String, String, bool, String);

pub(super) async fn copy_provider(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<String> {
    sqlx::query_scalar_with("SELECT provider_identity_hash FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND (root_id=$4 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$4::text))) AND NOT reauth_required FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_copy(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND provider_identity_hash=$4 AND NOT reauth_required AND (root_id=$5 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$5::text))) FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_destination(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NULL AND drive_root_allowed($3,$2,storage_id,'create')",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn copy_source(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<(String, i64, String)> {
    sqlx::query_as_with("SELECT artcl_nm,file_sz::bigint,file_sha256 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL AND drive_root_allowed($3,$2,storage_id,'read') FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn team_role(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT team_role_cd IN ('editor','admin') FROM doc_space_acs_authrt
         WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn settings(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with(
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            "SELECT jsonb_build_object('settings',(
          SELECT jsonb_build_object('connectionId',p.connection_id,'path',p.directory,
           'address',c.address,'create',p.allow_create,'update',p.allow_update,
           'delete',p.allow_delete,'push',jsonb_build_object(
             'create',p.push_create,'update',p.push_update,'delete',p.push_delete))
          FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
          WHERE p.folder_id=$4 AND p.space_id=$1 AND c.account_id=$2))
         FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
        ),
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn verify_editor(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 AND team_role_cd IN ('admin','editor') FOR SHARE")
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn verify_import(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND s3_objt_key IS NULL AND del_grp_idntfr IS NULL AND drive_root_allowed($3,$2,storage_id,'create')",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn mybox_list(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("sql/box-list.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn future(db: &mut sqlx::PgConnection, params: Params<1>) -> sqlx::Result<bool> {
    sqlx::query_scalar_with("SELECT $1::text::timestamptz>clock_timestamp()", params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_mybox(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,857129))",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn update_mybox(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE personal_drive_connection SET sealed_token=$2,credential_expires_at=$3::text::timestamptz,credential_revision=credential_revision+1,reauth_required=false,auth_checked_at=now(),mybox_revision=mybox_revision+1 WHERE id=$1 AND provider='mybox' AND account_id=$4 AND mybox_revision=$5",params.0)
        .execute(db)
        .await
}

pub(super) async fn remove_mybox(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("DELETE FROM personal_drive_connection WHERE account_id=$1 AND id=$2 AND provider='mybox' AND mybox_revision=$3",params.0)
        .execute(db)
        .await
}

pub(super) async fn insert_mybox(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,credential_expires_at,auth_checked_at) SELECT $1,$2,'mybox',$3,$4::text::timestamptz,now() WHERE (SELECT count(*) FROM personal_drive_connection WHERE account_id=$2)<8",params.0)
        .execute(db)
        .await
}

pub(super) async fn verify_mybox(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox' AND mybox_revision=$3 FOR SHARE",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn mybox_account(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
) -> sqlx::Result<Option<(String, i32, Value)>> {
    sqlx::query_as("SELECT sealed_token,mybox_revision,mybox_grants FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox'")
        .bind(id)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) async fn mybox_preferences(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE personal_drive_connection SET credential_expires_at=$3::text::timestamptz WHERE id=$1 AND account_id=$2 AND provider='mybox' AND mybox_revision=$4",params.0)
        .execute(db)
        .await
}

pub(super) async fn mybox_roots(
    db: &mut sqlx::PgConnection,
    params: Params<7>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE personal_drive_connection SET root_id=$3,root_name=$4,additional_roots=$5,mybox_grants=$6,mybox_revision=mybox_revision+1 WHERE id=$1 AND account_id=$2 AND mybox_revision=$7 AND provider='mybox'",params.0)
        .execute(db)
        .await
}

pub(super) async fn item_labels(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<(String, Uuid)>> {
    sqlx::query_as_with("SELECT a.item_id,a.label_id FROM personal_item_label a JOIN drive_label l ON l.id=a.label_id WHERE l.space_id=$1 AND a.drive_id=$2 AND a.item_id=ANY($3::text[])",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn authorize_transfer(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Option<(i32, String)>> {
    sqlx::query_as_with("SELECT d.mybox_revision,d.sealed_token FROM personal_drive_connection d
        JOIN mcp_acs_tkn t ON t.acnt_idntfr=d.account_id
        JOIN user_acnt a ON a.acnt_idntfr=t.acnt_idntfr
        JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
        WHERE d.id=$1 AND d.account_id=$2 AND t.doc_space_idntfr=$3 AND t.tkn_sha256=$4
        AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND a.acnt_stts_cd='active'
        AND d.provider='mybox' AND NOT d.reauth_required AND (d.credential_expires_at IS NULL OR d.credential_expires_at>now())
        AND (NOT $6 OR t.wrt_aprv_yn)
        AND (t.service_scopes IS NULL OR ('storage:read'=ANY(t.service_scopes) AND (NOT $6 OR 'storage:write'=ANY(t.service_scopes))))
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(d.mybox_grants) g WHERE (g->>'space')::int=$3 AND g->>'root'=$5 AND (g->>(CASE WHEN $6 THEN 'create' ELSE 'readOriginal' END))::boolean)
        FOR SHARE OF d,t,a,m",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn transfer_folders(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('drive',d.id,'root',r->>'id','name',r->>'name','create',g->'create','readOriginal',coalesce(g->'readOriginal','false'::jsonb))
        FROM personal_drive_connection d CROSS JOIN LATERAL jsonb_array_elements(d.mybox_grants) g
        CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots) r
        WHERE d.account_id=$1 AND d.provider='mybox' AND d.root_id IS NOT NULL AND NOT d.reauth_required
          AND (d.credential_expires_at IS NULL OR d.credential_expires_at>clock_timestamp())
          AND (g->>'space')::int IS NOT DISTINCT FROM $2 AND g->>'root'=r->>'id'
          AND ($3::uuid IS NULL OR EXISTS(SELECT FROM personal_item_label l JOIN drive_label b ON b.id=l.label_id WHERE b.space_id=$2 AND l.drive_id=d.id AND l.item_id=r->>'id' AND b.id=$3))
        ORDER BY d.created_at,d.id",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn reader_key(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar_with("SELECT sealed_token FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider='mybox' AND NOT reauth_required AND (credential_expires_at IS NULL OR credential_expires_at>now()) FOR SHARE",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn connection_status(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT to_jsonb(c) FROM (
           SELECT provider,count(*)::int AS connected,count(*) FILTER(WHERE mcp_enabled)::int AS enabled FROM personal_mail_connection WHERE account_id=$1 AND $2 AND (provider='bizbee' OR $3) GROUP BY provider
           UNION ALL SELECT provider,count(*)::int,count(*) FILTER(WHERE root_id IS NOT NULL AND NOT reauth_required)::int FROM personal_drive_connection WHERE account_id=$1 AND $4 GROUP BY provider
        ) c WHERE $5::text IS NULL OR provider=$5",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_token(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with(
        "SELECT 1 FROM mcp_acs_tkn WHERE tkn_idntfr=$1 FOR UPDATE",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn clear_handoff(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "DELETE FROM connection_handoff WHERE grant_id=$1 AND expires_at<=now()",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn create_handoff(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar_with("INSERT INTO connection_handoff(digest,grant_id,provider,action,expires_at)
      SELECT $1,tkn_idntfr,$2,$3,least(expry_dt,now()+interval '10 minutes') FROM mcp_acs_tkn WHERE tkn_idntfr=$4 AND tkn_sha256=$5 AND oauth_clnt_id='cibo-chatgpt' AND expry_dt>clock_timestamp() AND pkce_challenge IS NULL
        AND (SELECT count(*) FROM connection_handoff WHERE grant_id=$4)<20 RETURNING to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn dispatch_token(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<DispatchTokenRow>> {
    sqlx::query_as_with("SELECT t.tkn_idntfr,t.acnt_idntfr,t.service_scopes,coalesce(t.oauth_clnt_id='cibo-chatgpt',false),t.personal_mail_yn,t.personal_naver_yn,t.doc_space_idntfr,t.tkn_nm LIKE 'ChatGPT · Web 0.2.7 · %',m.acnt_idntfr IS NOT NULL
       FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr) LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
       WHERE t.tkn_sha256=$1 AND a.acnt_stts_cd='active' AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL
       AND (CASE WHEN $3 THEN t.oauth_clnt_id IS NOT NULL AND t.oauth_clnt_id<>'cibo-knowledge' AND t.oauth_rsrc_url=$2 ELSE t.oauth_clnt_id IS NULL END)
       AND (t.doc_space_idntfr IS NULL OR t.personal_mail_yn OR t.oauth_clnt_id='cibo-chatgpt')",params.0)
        .fetch_optional(db)
        .await
}

pub(super) type DispatchTokenRow = (
    Uuid,
    Uuid,
    Option<Vec<String>>,
    bool,
    bool,
    bool,
    Option<i32>,
    bool,
    bool,
);

pub(super) async fn verify_mail(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM personal_mail_connection WHERE account_id=$1 AND id=$2 AND mcp_enabled AND (provider='bizbee' OR $3)",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn team_enabled(
    db: &mut sqlx::PgConnection,
    digest: &str,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND oauth_clnt_id='cibo-chatgpt' AND acnt_idntfr=$2 AND doc_space_idntfr=$3)")
        .bind(digest)
        .bind(uid)
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn save_index(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE personal_drive_connection p SET recent_uploads=jsonb_build_array(jsonb_build_object('root_id',$3::text,'item_id',$4::text,'folded_name',$5::text,'parent_id',$6::text,'uploaded_at',statement_timestamp()))||COALESCE((SELECT jsonb_agg(u.entry ORDER BY u.pos) FROM jsonb_array_elements(p.recent_uploads) WITH ORDINALITY AS u(entry,pos) WHERE u.entry->>'item_id'<>$4 AND (u.entry->>'uploaded_at')::timestamptz>statement_timestamp()-interval '7 days'),'[]'::jsonb) WHERE p.id=$1 AND p.account_id=$2",params.0)
        .execute(db)
        .await
}

pub(super) async fn search_connections(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(Uuid, Value)>> {
    sqlx::query_as_with("SELECT id,jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots FROM personal_drive_connection WHERE account_id=$1 AND provider='onedrive' AND root_id IS NOT NULL AND ($2::uuid IS NULL OR id=$2) ORDER BY id",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn indexed_items(db: &PgPool, params: Params<4>) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar_with("SELECT item_id FROM personal_drive_connection p CROSS JOIN LATERAL jsonb_to_recordset(p.recent_uploads) AS u(root_id text,item_id text,folded_name text,uploaded_at timestamptz) WHERE p.id=$1 AND p.account_id=$2 AND u.root_id=$3 AND u.uploaded_at>now()-interval '7 days' AND strpos(u.folded_name,$4)>0 ORDER BY uploaded_at DESC LIMIT 20",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_index(
    db: &PgPool,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider_identity_hash=$3 AND NOT reauth_required AND jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots=$4",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_sync(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987))",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn sync_binding(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<SyncBindingRow> {
    sqlx::query_as_with("SELECT folder_id,svn_id,directory,sync_state,baseline,commit_log->0 IS NOT NULL AND commit_log->0->>'revision' IS NULL FROM google_svn_binding WHERE id=$1 AND drive_id=$2 AND root_id=$3 FOR UPDATE",params.0)
        .fetch_one(db)
        .await
}

pub(super) type SyncBindingRow = (String, Uuid, String, Value, Value, bool);

pub(super) async fn apply_sync(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE google_svn_binding SET sync_state=$1 WHERE id=$2 AND drive_id=$3 AND root_id=$4 AND sync_state=$5",params.0)
        .execute(db)
        .await
}

pub(super) async fn finish_sync(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<String> {
    sqlx::query_scalar_with(
        r#"UPDATE google_svn_binding SET checked_at=now(),baseline=$1 WHERE id=$2 AND drive_id=$3 AND root_id=$4 AND sync_state=$5 AND baseline=$6 RETURNING to_char(checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_sync(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with(
        "SELECT 1 FROM google_svn_binding WHERE drive_id=$1 AND id=$2 AND root_id=$3",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn svn_account(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<(String, String)> {
    sqlx::query_as_with(
        "SELECT address,username FROM personal_svn_connection WHERE id=$1 AND account_id=$2",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn verify_approval(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2 AND expry_dt>now() AND pkce_challenge IS NULL AND (service_scopes IS NULL OR service_scopes @> ARRAY['repository:read','repository:write','storage:read']::text[]) FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_session(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM lgn_ssn WHERE ssn_tkn_sha256=$1 AND acnt_idntfr=$2 AND expry_dt>now() FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn approval_time(db: &mut sqlx::PgConnection) -> sqlx::Result<String> {
    sqlx::query_scalar(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(db)
    .await
}

pub(super) async fn save_review(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE google_svn_binding SET commit_log=jsonb_build_array($2::jsonb)||(commit_log - 19) WHERE id=$1 AND drive_id=$3 AND root_id=$4 AND sync_state=$5 AND (commit_log->0 IS NULL OR commit_log->0->>'revision' IS NOT NULL)",params.0)
        .execute(db)
        .await
}

pub(super) async fn commit_state(
    db: &mut sqlx::PgConnection,
    binding: Uuid,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar("SELECT commit_log->0 FROM google_svn_binding WHERE id=$1")
        .bind(binding)
        .fetch_one(db)
        .await
}

pub(super) async fn reconciliation_account(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<(String, String)> {
    sqlx::query_as_with("SELECT address,username FROM personal_svn_connection WHERE id=$1 AND account_id=$2 FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn reconcile(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE google_svn_binding SET baseline=$2,sync_state=$3,commit_log=jsonb_set(commit_log,'{0,revision}',to_jsonb($4::bigint)),checked_at=NULL WHERE id=$1 AND commit_log->0=$5",params.0)
        .execute(db)
        .await
}

pub(super) async fn proposal_time(db: &mut sqlx::PgConnection) -> sqlx::Result<String> {
    sqlx::query_scalar(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(db)
    .await
}

pub(super) async fn verify_confirmation(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("SELECT 1 FROM google_svn_binding WHERE id=$1 AND xmin::text=$2 AND mcp_review_label IS NOT NULL FOR UPDATE",params.0)
        .fetch_one(db)
        .await
}

fn disconnect_sql(route: &str) -> Result<&'static str> {
    Ok(match route {
        "/api/personal-drives/{id}" => {
            "DELETE FROM personal_drive_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/personal-svn/{id}" => {
            "DELETE FROM personal_svn_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/gitlab/connections/{id}" => {
            "DELETE FROM gitlab_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/gitlab/projects/{id}" => {
            "DELETE FROM gitlab_project p USING gitlab_connection c
             WHERE p.id=$1 AND p.connection_id=c.id AND c.account_id=$2
             AND (p.space_id=$3 OR p.space_id IS NULL)"
        }
        _ => return Err(Error(Code::NOT_FOUND)),
    })
}

pub(super) async fn disconnect(a: &mut management::Account, id: Uuid, route: &str) -> Result<()> {
    let sql = disconnect_sql(route)?;
    let mut query = sqlx::query(sql).bind(id).bind(a.uid);
    if route == "/api/gitlab/projects/{id}" {
        query = query.bind(a.space);
    }
    if query.execute(&mut *a.tx).await?.rows_affected() != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    Ok(())
}
