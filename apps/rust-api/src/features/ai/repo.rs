use crate::platform::statements::Params;
use crate::*;

pub(super) async fn session_member(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Option<SessionMemberRow>> {
    sqlx::query_as_with(
        "SELECT a.acnt_idntfr,m.doc_space_idntfr,a.acnt_stts_cd='active',a.role_cd='admin'
 FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
 LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND
 (m.doc_space_idntfr=s.active_space_idntfr OR (s.active_space_idntfr IS NULL AND m.default_yn))
 WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() FOR SHARE OF a,s",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) type SessionMemberRow = (Uuid, Option<i32>, bool, bool);

pub(super) async fn list_accounts(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("sql/accounts_admin.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn pending_count(db: &mut sqlx::PgConnection) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT count(*) FROM user_acnt WHERE acnt_stts_cd='pending'")
        .fetch_one(db)
        .await
}

pub(super) async fn update_limit(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE doc_space SET file_upld_lmt_mib=$1 WHERE doc_space_idntfr=$2",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn distinct_terms(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<i64> {
    sqlx::query_scalar_with("SELECT count(DISTINCT lower(regexp_replace(normalize(t,NFC),'[[:space:]]+',' ','g'))) FROM unnest($1::text[]) AS u(t)",params.0)
        .fetch_one(db)
        .await
}

fn save_type_sql(query: &str) -> String {
    format!("{query} RETURNING jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'terms',clsfc_term_list,'active',use_yn)")
}

pub(super) async fn list_invites(
    db: &mut sqlx::PgConnection,
    admin: bool,
    uid: Uuid,
) -> sqlx::Result<Value> {
    sqlx::query_scalar(r#"SELECT jsonb_build_object('invites',ARRAY(
 SELECT jsonb_build_object('id',i.id,'recipient',i.recipient,'name',s.doc_space_nm,'expires_at',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM team_invite i JOIN doc_space s ON s.doc_space_idntfr=i.space_id JOIN user_acnt a ON a.acnt_idntfr=i.issuer
 WHERE i.expires_at>now() AND a.role_cd='admin' AND a.acnt_stts_cd='active' AND ($1 OR i.recipient=$2) ORDER BY i.expires_at),
 'spaces',ARRAY(SELECT jsonb_build_object('id',doc_space_idntfr,'name',doc_space_nm) FROM doc_space WHERE $1 ORDER BY doc_space_idntfr))"#)
        .bind(admin)
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_space(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn create_invite(
    db: &mut sqlx::PgConnection,
    recipient: Uuid,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO team_invite(id,recipient,issuer,space_id)
 SELECT gen_random_uuid(),$1,$2,$3 WHERE EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$1 AND acnt_stts_cd='active')
 AND NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$3)
 ON CONFLICT(recipient,space_id) DO UPDATE SET id=excluded.id,issuer=excluded.issuer,expires_at=excluded.expires_at")
        .bind(recipient)
        .bind(uid)
        .bind(space)
        .execute(db)
        .await
}

pub(super) async fn find_invite(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
    admin: bool,
) -> sqlx::Result<(i32, Uuid)> {
    sqlx::query_as("SELECT space_id,issuer FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3)")
        .bind(id)
        .bind(uid)
        .bind(admin)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_users(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    issuer: Uuid,
) -> sqlx::Result<Vec<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_stts_cd='active' AND (acnt_idntfr=$1 OR (acnt_idntfr=$2 AND role_cd='admin')) ORDER BY 1 FOR UPDATE")
        .bind(uid)
        .bind(issuer)
        .fetch_all(db)
        .await
}

pub(super) async fn remove_invite(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
    admin: bool,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("DELETE FROM team_invite WHERE id=$1 AND (recipient=$2 OR $3) AND expires_at>clock_timestamp() RETURNING id")
        .bind(id)
        .bind(uid)
        .bind(admin)
        .fetch_one(db)
        .await
}

pub(super) async fn add_member(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,trash_purge_yn,root_acl_enabled,default_yn) SELECT $1,$2,'viewer',false,true,NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn) ON CONFLICT DO NOTHING")
        .bind(uid)
        .bind(space)
        .execute(db)
        .await
}

fn list_tokens_sql() -> String {
    format!("SELECT {FIELDS} FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND (doc_space_idntfr=$2 OR doc_space_idntfr IS NULL OR personal_mail_yn) AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now() ORDER BY reg_dt DESC")
}

pub(super) async fn lock_tokens(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,93471))",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn verify_member(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query(
        "SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2 FOR SHARE",
    )
    .bind(uid)
    .bind(space)
    .fetch_one(db)
    .await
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

pub(super) async fn count_tokens(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT count(*) FROM mcp_acs_tkn WHERE acnt_idntfr=$1")
        .bind(uid)
        .fetch_one(db)
        .await
}

fn insert_token_sql() -> String {
    format!("INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,original_read_yn) VALUES($1,$2,$3,$4,$5) RETURNING {FIELDS}")
}

pub(super) async fn revoke_token(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with("DELETE FROM mcp_acs_tkn WHERE tkn_idntfr=$1 AND acnt_idntfr=$2 AND (doc_space_idntfr=$3 OR doc_space_idntfr IS NULL OR personal_mail_yn) RETURNING tkn_idntfr",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn redeem_handoff(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("DELETE FROM connection_handoff h USING mcp_acs_tkn t WHERE h.digest=$1 AND h.grant_id=t.tkn_idntfr AND t.acnt_idntfr=$2 AND t.oauth_clnt_id='cibo-chatgpt' AND t.pkce_challenge IS NULL AND t.expry_dt>now() AND h.expires_at>now() RETURNING jsonb_build_object('provider',h.provider,'action',h.action)",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn catalog_access(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT role_cd='admin' FROM user_acnt WHERE acnt_idntfr=$1")
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) async fn team_role(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT team_role_cd FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active' FOR SHARE OF m,a")
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn list_jobs(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("sql/ai-jobs.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn list_holds(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(include_str!("sql/ai-holds.sql"), params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn retention(db: &mut sqlx::PgConnection, space: i32) -> sqlx::Result<Value> {
    sqlx::query_scalar("SELECT to_jsonb(history_count) FROM doc_space WHERE doc_space_idntfr=$1")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn set_retention(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE doc_space SET history_count=$2 WHERE doc_space_idntfr=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn lock_policy_space(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn folder_path(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<(Vec<Uuid>, i32)> {
    sqlx::query_as(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "SELECT ids,storage_id FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
    ))
    .bind(space)
    .bind(uid)
    .bind(false)
    .bind(id)
    .fetch_one(db)
    .await
}

pub(super) async fn policies(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT to_jsonb(p) FROM ai_folder_policy p WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],folder_id)",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn drive_permissions(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('create',drive_root_allowed($1,$2,$3,'create'),'update',drive_root_allowed($1,$2,$3,'update'),'delete',drive_root_allowed($1,$2,$3,'delete'))",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn managers(db: &mut sqlx::PgConnection, space: i32) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',a.acnt_idntfr,'email',a.user_eml_addr) FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.doc_space_idntfr=$1 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' ORDER BY a.user_eml_addr")
        .bind(space)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_manager(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.doc_space_idntfr=$1 AND m.acnt_idntfr=$2 AND m.team_role_cd='editor' AND a.acnt_stts_cd='active' FOR SHARE OF m,a")
        .bind(space)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) async fn remove_policy(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM ai_folder_policy WHERE folder_id=$1 AND space_id=$2")
        .bind(id)
        .bind(space)
        .execute(db)
        .await
}

pub(super) async fn save_policy(
    db: &mut sqlx::PgConnection,
    params: Params<9>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("INSERT INTO ai_folder_policy AS f(folder_id,space_id,mode,allow_create,allow_update,allow_delete,manager_id,delegated,chatgpt_reader) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING to_jsonb(f)",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn apply_policy(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(include_str!("sql/ai-retire.sql"), params.0)
        .execute(db)
        .await
}

pub(super) async fn record_policy(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO ai_policy_history(space_id,folder_id,actor_id,before_policy,after_policy) VALUES($1,$2,$3,$4,$5)",params.0)
        .execute(db)
        .await
}

pub(super) async fn conflicts(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar(include_str!("sql/conflict.sql"))
        .bind(id)
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn lock_writer(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn allow_create(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 WHERE ai_allowed($1,$2,'create')", params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn can_reverse(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar_with("WITH RECURSIVE items AS (
        SELECT artcl_idntfr,up_artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$2 AND doc_space_idntfr=$1
        UNION ALL SELECT d.artcl_idntfr,d.up_artcl_idntfr FROM items i JOIN doc_artcl d ON d.up_artcl_idntfr=i.artcl_idntfr WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NOT DISTINCT FROM $3::uuid)
        SELECT bool_and(ai_allowed($1,i.artcl_idntfr,op) AND (i.artcl_idntfr<>$2 OR ai_allowed($1,i.up_artcl_idntfr,op)) AND NOT EXISTS(SELECT FROM ai_folder_policy WHERE folder_id=i.artcl_idntfr AND mode='work')) FROM items i CROSS JOIN unnest($4::text[]) AS op",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn rewind_events(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Vec<RewindEventsRow>> {
    sqlx::query_as_with("SELECT e.id,e.action,e.before_state,e.after_state FROM ai_event e JOIN ai_job j ON j.id=e.job_id WHERE j.id=$1 AND e.file_id=$2 AND j.space_id=$3 AND (j.actor=$4 OR $5) AND e.restored_at IS NULL ORDER BY e.created_at DESC LIMIT $6 FOR UPDATE OF e",params.0)
        .fetch_all(db)
        .await
}

pub(super) type RewindEventsRow = (Uuid, String, Option<Value>, Value);

pub(super) async fn current_file(
    db: &mut sqlx::PgConnection,
    file: Uuid,
    space: i32,
) -> sqlx::Result<Value> {
    sqlx::query_scalar("SELECT jsonb_build_object('parent',up_artcl_idntfr,'name',artcl_nm,'revision',cn_ver_no,'trash',del_grp_idntfr,'sha256',file_sha256,'folder',s3_objt_key IS NULL) FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 FOR UPDATE")
        .bind(file)
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_file(
    db: &mut sqlx::PgConnection,
    file: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query(
        "SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL LIMIT 1",
    )
    .bind(file)
    .fetch_optional(db)
    .await
}

pub(super) async fn mark_reversed(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE ai_event SET restored_at=now(),restored_by=$2 WHERE id=ANY($1)",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn allow_update(
    db: &mut sqlx::PgConnection,
    space: i32,
    file: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 WHERE ai_allowed($1,$2,'update')")
        .bind(space)
        .bind(file)
        .fetch_optional(db)
        .await
}

pub(super) async fn close_job(
    db: &mut sqlx::PgConnection,
    job: Uuid,
    space: i32,
    uid: Uuid,
    admin: bool,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE ai_job SET closed_at=coalesce(closed_at,now()) WHERE id=$1 AND space_id=$2 AND (actor=$3 OR $4)")
        .bind(job)
        .bind(space)
        .bind(uid)
        .bind(admin)
        .execute(db)
        .await
}

pub(super) async fn affected_files(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(Uuid, Uuid)>> {
    sqlx::query_as_with("SELECT id,file_id FROM ai_event WHERE job_id=$1 AND id=ANY($2) AND restored_at IS NULL ORDER BY created_at DESC",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn upload_snapshot(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<UploadSnapshotRow>> {
    sqlx::query_as("SELECT d.artcl_idntfr,u.job_id,u.prev_ver_no,d.cn_ver_no,b.s3_objt_key,b.file_sha256,d.s3_objt_key,d.file_sha256,u.file_sha256,u.conflict_bytes,u.conflict,m.root_acl_enabled,lower(d.artcl_nm) LIKE '%.xlsx'
        FROM mcp_upld_req u JOIN mcp_acs_tkn t USING(tkn_idntfr)
        JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
        JOIN ai_job j ON j.id=u.job_id AND j.actor=$2 AND j.space_id=$3
        JOIN doc_artcl d ON d.artcl_idntfr=u.repl_artcl_idntfr AND d.storage_id=u.storage_id AND d.doc_space_idntfr=$3 AND d.del_grp_idntfr IS NULL
        JOIN doc_artcl_ver b ON b.artcl_idntfr=d.artcl_idntfr AND b.cn_ver_no=u.prev_ver_no AND b.storage_id=d.storage_id AND b.file_sha256=u.base_sha256
        JOIN object_storage s ON s.storage_id=u.storage_id AND s.owner_space_idntfr=$3
        WHERE u.conflict_id=$1 AND u.expry_dt>clock_timestamp() AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3
        AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND t.edit_aprv_yn AND t.original_read_yn
        AND d.cn_ver_no=(u.conflict->>'revision')::int AND d.cn_ver_no-u.prev_ver_no BETWEEN 1 AND 3
        AND d.up_artcl_idntfr=u.up_artcl_idntfr AND d.artcl_nm=u.artcl_nm AND lower(d.artcl_nm) ~ '[.](txt|md|csv|xlsx)$'
        AND length(u.conflict_bytes)=u.file_sz AND u.file_sz<=2097152 AND j.closed_at IS NULL AND j.active_until>now()
        AND u.write_generation=s.write_generation AND NOT s.writes_paused
        AND drive_root_allowed($2,$3,u.storage_id,'update') AND ai_allowed($3,d.artcl_idntfr,'update')
        FOR UPDATE OF u,d FOR SHARE OF t,j,m,b,s")
        .bind(id)
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) type UploadSnapshotRow = (
    Uuid,
    Uuid,
    i32,
    i32,
    Uuid,
    String,
    Uuid,
    String,
    String,
    Vec<u8>,
    Value,
    bool,
    bool,
);

pub(super) async fn file_storage(db: &mut sqlx::PgConnection, file: Uuid) -> sqlx::Result<i32> {
    sqlx::query_scalar("SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=$1")
        .bind(file)
        .fetch_one(db)
        .await
}

pub(super) async fn set_job(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("SELECT set_config('cibo.ai_job',$1,true)", params.0)
        .execute(db)
        .await
}

pub(super) async fn update_file(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<i32> {
    sqlx::query_scalar_with("UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,cn_ver_no=cn_ver_no+1,rstr_src_ver_no=NULL WHERE artcl_idntfr=$1 RETURNING cn_ver_no",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn clear_text(
    db: &mut sqlx::PgConnection,
    file: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1")
        .bind(file)
        .execute(db)
        .await
}

pub(super) async fn queue_text(
    db: &mut sqlx::PgConnection,
    file: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) VALUES($1)")
        .bind(file)
        .execute(db)
        .await
}

pub(super) async fn log_change(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    file: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.replace',$2)")
        .bind(uid)
        .bind(file)
        .execute(db)
        .await
}

pub(super) async fn resolve_upload(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE mcp_upld_req SET saved_result=$2,conflict=NULL,conflict_bytes=NULL,conflict_id=NULL WHERE conflict_id=$1 AND expry_dt>clock_timestamp()",params.0)
        .execute(db)
        .await
}

const FIELDS: &str = r#"jsonb_build_object('id',tkn_idntfr,'name',tkn_nm,'issued_at',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'expires_at',to_char(coalesce(rfrsh_expry_dt,expry_dt) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'originals',original_read_yn,'oauth',oauth_rsrc_url IS NOT NULL,'personal',doc_space_idntfr IS NULL)"#;

fn type_mutation(existing: bool) -> String {
    let values="normalize($2::text,NFC),normalize($3::text,NFC),ARRAY(SELECT normalize(t,NFC) FROM unnest($4::text[]) AS u(t)),$5";
    if existing {
        format!("UPDATE doc_type_def SET (doc_type_nm,doc_type_expln,clsfc_term_list,use_yn)=({values}) WHERE doc_type_cd=$1")
    } else {
        format!("INSERT INTO doc_type_def(doc_type_cd,doc_type_nm,doc_type_expln,clsfc_term_list,use_yn) VALUES($1,{values})")
    }
}

pub(super) async fn list_tokens(a: &mut management::Account) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(&list_tokens_sql())
        .bind(a.uid)
        .bind(a.space)
        .fetch_all(&mut *a.tx)
        .await
}

pub(super) async fn insert_token(
    a: &mut management::Account,
    name: &str,
    token: &str,
    originals: bool,
) -> sqlx::Result<Value> {
    sqlx::query_scalar(&insert_token_sql())
        .bind(a.uid)
        .bind(a.space)
        .bind(name)
        .bind(hash(token))
        .bind(a.space.is_some() && originals)
        .fetch_one(&mut *a.tx)
        .await
}

pub(super) async fn save_type(
    a: &mut management::Account,
    existing: bool,
    id: String,
    name: &str,
    description: &str,
    terms: Vec<String>,
    active: bool,
) -> sqlx::Result<Value> {
    sqlx::query_scalar(&save_type_sql(&type_mutation(existing)))
        .bind(id)
        .bind(name)
        .bind(description)
        .bind(terms)
        .bind(active)
        .fetch_one(&mut *a.tx)
        .await
}
