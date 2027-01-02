use crate::platform::statements::{Rows, Scalar, Statement};
use crate::*;

pub(super) async fn impact(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<sqlx::types::Json<super::service::Impact>> {
    sqlx::query_scalar(include_str!("sql/entry-impact.sql"))
        .bind(space)
        .bind(uid)
        .bind(false)
        .bind(id)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_trash(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND (team_role_cd<>'viewer' OR trash_purge_yn)")
        .bind(space)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) fn trash_entry<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(
        r#"SELECT jsonb_build_object('id',artcl_idntfr,'name',artcl_nm,'folder',s3_objt_key IS NULL,'trashed_at',to_char(del_dt AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'canRestore',drive_root_allowed($2,$1,storage_id,'update'),'canPurge',drive_root_allowed($2,$1,storage_id,'purge'))
 FROM doc_artcl JOIN object_storage USING(storage_id) WHERE doc_space_idntfr=$1 AND del_grp_idntfr=artcl_idntfr AND owner_space_idntfr=$1 ORDER BY del_dt DESC,artcl_idntfr"#,
    )
}

pub(super) fn trash_plan<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/trash-links.sql"))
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

pub(super) fn current_entry<'q>() -> Rows<'q, CurrentEntryRow> {
    sqlx::query_as("SELECT artcl_nm,up_artcl_idntfr,s3_objt_key IS NOT NULL,storage_id,del_grp_idntfr,drive_root_allowed($3,$2,storage_id,$4) FROM doc_artcl JOIN object_storage USING(storage_id) WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND owner_space_idntfr=$2")
}

pub(super) type CurrentEntryRow = (String, Option<Uuid>, bool, i32, Option<Uuid>, bool);

pub(super) fn rename<'q>() -> Statement<'q> {
    sqlx::query("UPDATE doc_artcl SET artcl_nm=$2 WHERE artcl_idntfr=$1")
}

pub(super) fn destination<'q>() -> Rows<'q, (i32, bool, bool)> {
    sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT storage_id,$5=ANY(ids),drive_root_allowed($2,$1,storage_id,'create') FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"))
}

pub(super) fn move_entry<'q>() -> Statement<'q> {
    sqlx::query("UPDATE doc_artcl SET up_artcl_idntfr=$2 WHERE artcl_idntfr=$1")
}

pub(super) fn cancel_reviews<'q>() -> Statement<'q> {
    sqlx::query("UPDATE svn_commit_review SET status='cancelled' WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) AND status='pending'")
}

pub(super) async fn clear_policy(
    db: &mut sqlx::PgConnection,
    space: i32,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM svn_folder_policy WHERE space_id=$1 AND folder_id=$2")
        .bind(space)
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn move_tree(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("WITH RECURSIVE subtree(id) AS (SELECT $1::uuid UNION ALL SELECT d.artcl_idntfr FROM doc_artcl d JOIN subtree t ON d.up_artcl_idntfr=t.id JOIN object_storage s ON s.storage_id=d.storage_id WHERE d.del_grp_idntfr IS NULL AND d.doc_space_idntfr=$2 AND s.owner_space_idntfr=$2) UPDATE doc_artcl SET del_grp_idntfr=$1,del_dt=now() WHERE artcl_idntfr IN (SELECT id FROM subtree)")
        .bind(id)
        .bind(space)
        .execute(db)
        .await
}

pub(super) fn lock_entry<'q>() -> Statement<'q> {
    sqlx::query("SELECT 1 FROM doc_artcl JOIN object_storage USING(storage_id) WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND owner_space_idntfr=$2")
}

pub(super) fn set_trash<'q>() -> Statement<'q> {
    sqlx::query("UPDATE doc_artcl d SET artcl_nm=CASE WHEN artcl_idntfr=$1 THEN $2 ELSE artcl_nm END,del_grp_idntfr=NULL,del_dt=NULL FROM object_storage s WHERE d.del_grp_idntfr=$1 AND d.doc_space_idntfr=$3 AND d.storage_id=s.storage_id AND s.owner_space_idntfr=$3")
}

pub(super) fn log_change<'q>() -> Statement<'q> {
    sqlx::query(
        "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES ($1,$2,$3)",
    )
}

pub(super) async fn upload_parent(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<(i32, i32, i32)> {
    sqlx::query_as("SELECT s.file_upld_lmt_mib::int,d.storage_id,o.write_generation FROM doc_artcl d JOIN doc_space s USING(doc_space_idntfr)
        JOIN object_storage o ON o.storage_id=d.storage_id AND o.owner_space_idntfr=d.doc_space_idntfr
        WHERE d.artcl_idntfr=$1 AND d.doc_space_idntfr=$2 AND d.del_grp_idntfr IS NULL AND d.s3_objt_key IS NULL AND (d.storage_id=1 OR o.connection_state='active')
        AND drive_root_allowed($3,$2,d.storage_id,'create') FOR SHARE OF d,o")
        .bind(id)
        .bind(space)
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_upload(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn paused(
    db: &mut sqlx::PgConnection,
    space: i32,
    store: i32,
) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT writes_paused FROM object_storage WHERE storage_id=$2 AND owner_space_idntfr=$1 FOR SHARE")
        .bind(space)
        .bind(store)
        .fetch_one(db)
        .await
}

pub(super) fn duplicate<'q>() -> Scalar<'q, bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT FROM doc_artcl WHERE doc_space_idntfr=$1 AND del_grp_idntfr IS NULL AND ((up_artcl_idntfr=$2 AND artcl_nm=$3) OR (file_sha256=$4 AND file_sz=$5)))")
}

pub(super) fn create_file<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256,storage_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING artcl_idntfr")
}

pub(super) async fn queue_text(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) SELECT artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1 AND lower(artcl_nm) ~ '[.](pdf|docx|pptx|txt|md|epub|xlsx|xlsm|csv|hwpx)$'")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn log_upload(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.upload',$2)")
        .bind(uid)
        .bind(id)
        .execute(db)
        .await
}

pub(super) fn file_metadata<'q>() -> Rows<'q, FileMetadataRow> {
    sqlx::query_as("SELECT s3_objt_key,file_sz::bigint,artcl_nm,storage_id FROM doc_artcl
        WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND del_grp_idntfr IS NULL AND s3_objt_key IS NOT NULL AND drive_root_allowed($3,$2,storage_id,'read')")
}

pub(super) type FileMetadataRow = (Uuid, i64, String, i32);

pub(super) async fn retry_text(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE doc_artcl_txt SET prcs_stts_cd='processing',fail_rsn=NULL WHERE artcl_idntfr=$1 AND prcs_stts_cd='failed'")
        .bind(id)
        .execute(db)
        .await
}

pub(super) fn redeem_ticket<'q>() -> Rows<'q, RedeemTicketRow> {
    sqlx::query_as("DELETE FROM mcp_download_request d USING mcp_acs_tkn t WHERE d.ticket_hash=$1 AND d.expires_at>now() AND d.token_id=t.tkn_idntfr RETURNING t.acnt_idntfr,t.doc_space_idntfr,d.file_id,d.revision,d.storage_id,d.object_key,d.token_id")
}

pub(super) type RedeemTicketRow = (Uuid, i32, Uuid, i32, i32, String, Uuid);

pub(super) fn download_file<'q>() -> Rows<'q, (String, Option<i64>)> {
    sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT f.artcl_nm,f.file_sz::bigint FROM tree f WHERE f.artcl_idntfr=$4 AND f.cn_ver_no=$5 AND f.storage_id=$6 AND f.s3_objt_key::text=$7 AND EXISTS(SELECT 1 FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr) JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.tkn_idntfr=$8 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$1 AND t.original_read_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND a.acnt_stts_cd='active')"))
}

pub(super) async fn lock_restore(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn restore_session(
    db: &mut sqlx::PgConnection,
    digest: &str,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar(
        "SELECT m.root_acl_enabled FROM lgn_ssn s JOIN user_acnt u USING(acnt_idntfr)
         JOIN doc_space_acs_authrt m USING(acnt_idntfr)
         WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND u.acnt_idntfr=$2
         AND m.doc_space_idntfr=$3 AND s.active_space_idntfr=$3 AND u.acnt_stts_cd='active'
         AND m.team_role_cd IN ('admin','editor')
         FOR SHARE OF s,u,m",
    )
    .bind(digest)
    .bind(uid)
    .bind(space)
    .fetch_optional(db)
    .await
}

pub(super) fn restore_entry<'q>() -> Rows<'q, RestoreEntryRow> {
    sqlx::query_as("SELECT f.cn_ver_no,f.rstr_src_ver_no,f.file_sz::bigint,f.file_sha256,f.storage_id
             FROM doc_artcl f JOIN doc_artcl p ON p.artcl_idntfr=f.up_artcl_idntfr
             WHERE f.artcl_idntfr=$1 AND f.doc_space_idntfr=$2 AND f.del_grp_idntfr IS NULL
             AND p.doc_space_idntfr=$2 AND p.del_grp_idntfr IS NULL AND p.s3_objt_key IS NULL
             AND p.storage_id=f.storage_id AND drive_root_allowed($3,$2,f.storage_id,'update') AND f.s3_objt_key IS NOT NULL
             AND f.file_sz IS NOT NULL AND f.file_sha256 IS NOT NULL FOR UPDATE OF f")
}

pub(super) type RestoreEntryRow = (i32, Option<i32>, i64, String, i32);

pub(super) async fn restore_storage(
    db: &mut sqlx::PgConnection,
    space: i32,
    store: i32,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query(
        "SELECT 1 FROM object_storage WHERE storage_id=$2 AND owner_space_idntfr=$1
         AND NOT writes_paused FOR SHARE",
    )
    .bind(space)
    .bind(store)
    .fetch_optional(db)
    .await
}

pub(super) async fn lock_versions(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("LOCK TABLE doc_artcl_ver IN SHARE ROW EXCLUSIVE MODE")
        .execute(db)
        .await
}

pub(super) fn version<'q>() -> Rows<'q, (String, i64, String)> {
    sqlx::query_as(
        "SELECT s3_objt_key::text,file_sz::bigint,file_sha256 FROM doc_artcl_ver
         WHERE artcl_idntfr=$1 AND cn_ver_no=$2 AND storage_id=$3",
    )
}

pub(super) fn restore_file<'q>() -> Statement<'q> {
    sqlx::query(
        "UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,
         cn_ver_no=cn_ver_no+1,rstr_src_ver_no=$5 WHERE artcl_idntfr=$1",
    )
}

pub(super) async fn clear_text(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn restore_text(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO doc_artcl_txt(artcl_idntfr) SELECT artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=$1 AND lower(artcl_nm) ~ '[.](pdf|docx|pptx|txt|md|epub|xlsx|xlsm|csv|hwpx)$'")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn log_restore(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'file.restore',$2)")
        .bind(uid)
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn upload_token(
    db: &mut sqlx::PgConnection,
    digest: &str,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<Uuid>> {
    sqlx::query_scalar("SELECT t.tkn_idntfr FROM mcp_acs_tkn t JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr) WHERE t.tkn_sha256=$1 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$3 AND t.wrt_aprv_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL AND m.team_role_cd IN ('admin','editor') FOR UPDATE OF t")
        .bind(digest)
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn upload_folder(db: &mut sqlx::PgConnection, space: i32) -> sqlx::Result<Uuid> {
    sqlx::query_scalar("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr IS NULL AND storage_id=1")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) fn write_generation<'q>() -> Scalar<'q, i32> {
    sqlx::query_scalar("SELECT write_generation FROM object_storage WHERE storage_id=$3 AND owner_space_idntfr=$1 AND NOT writes_paused AND ai_allowed($1,$2,'create') FOR SHARE")
}

pub(super) fn ticket_count<'q>() -> Scalar<'q, i64> {
    sqlx::query_scalar("SELECT count(*) FROM mcp_upld_req WHERE tkn_idntfr=$1 AND expry_dt>now() AND write_generation=$2")
}

pub(super) fn open_job<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("SELECT id FROM ai_job WHERE id=$1 AND actor=$2 AND space_id=$3 AND active_until>now() AND closed_at IS NULL FOR SHARE")
}

pub(super) fn create_job<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("INSERT INTO ai_job(space_id,actor,client_name,title,active_until,explicit_job) SELECT doc_space_idntfr,acnt_idntfr,coalesce(oauth_clnt_id,tkn_nm),'파일 작업',now()+interval '24 hours',false FROM mcp_acs_tkn WHERE tkn_idntfr=$1 RETURNING id")
}

pub(super) fn create_ticket<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO mcp_upld_req(req_sha256,tkn_idntfr,up_artcl_idntfr,artcl_nm,file_sz,file_sha256,storage_id,write_generation,job_id) VALUES($1,$2,$3,$4,$5,$6,$9,$7,$8)")
}

pub(super) fn lock_accept<'q>() -> Statement<'q> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
}

pub(super) async fn restrict_role(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
        .execute(db)
        .await
}

pub(super) fn set_actor<'q>() -> Statement<'q> {
    sqlx::query(
        "SELECT set_config('cibo.drive_actor',$1,true),set_config('cibo.drive_space',$2,true)",
    )
}

pub(super) fn set_job<'q>() -> Statement<'q> {
    sqlx::query("SELECT set_config('cibo.ai_job',$1,true)")
}

pub(super) fn uploaded_file<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_nm=$3 AND file_sz=$4 AND file_sha256=$5 AND del_grp_idntfr IS NULL AND storage_id=$6")
}

pub(super) async fn reset_role(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL ROLE NONE").execute(db).await
}

pub(super) fn prune_size<'q>() -> Statement<'q> {
    sqlx::query(include_str!("sql/prune-size.sql"))
}

pub(super) async fn restore_role(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL ROLE cibo_drive_scoped")
        .execute(db)
        .await
}

pub(super) fn directory<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/directory.sql")
    ))
}

pub(super) async fn lock_create(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) fn create_folder<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,creatr_acnt_idntfr,storage_id)
      SELECT $1,p.artcl_idntfr,normalize($4::text,NFC),$2,p.storage_id
      FROM doc_artcl p JOIN object_storage s USING(storage_id)
      JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.doc_space_idntfr AND m.acnt_idntfr=$2
      WHERE p.doc_space_idntfr=$1 AND p.artcl_idntfr=$3 AND s.owner_space_idntfr=$1 AND NOT s.writes_paused
        AND p.del_grp_idntfr IS NULL AND p.s3_objt_key IS NULL AND m.team_role_cd IN ('admin','editor')
        AND drive_root_allowed($2,$1,p.storage_id,'create') RETURNING artcl_idntfr")
}

pub(super) async fn log_folder(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'folder.create',$2)")
        .bind(uid)
        .bind(id)
        .execute(db)
        .await
}

pub(super) fn destinations<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "
      , counts AS (SELECT parent,count(*) AS n FROM tree
        CROSS JOIN LATERAL unnest(ids[1:cardinality(ids)-1]) AS ancestors(parent)
        WHERE s3_objt_key IS NOT NULL GROUP BY parent)
      SELECT jsonb_build_object('id',artcl_idntfr,'path',path,'file_count',coalesce(n,0))
      FROM tree LEFT JOIN counts ON parent=artcl_idntfr
      WHERE s3_objt_key IS NULL AND NOT ($4::uuid=ANY(ids))
        AND storage_id=(SELECT storage_id FROM tree WHERE artcl_idntfr=$4) ORDER BY path"
    ))
}

pub(super) fn thumbnail<'q>() -> Scalar<'q, Vec<u8>> {
    sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"
      SELECT t.thmb_img FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE f.artcl_idntfr=$4 AND ($5::integer IS NULL OR f.cn_ver_no=$5) AND t.thmb_img IS NOT NULL"))
}

pub(super) fn select_space<'q>() -> Statement<'q> {
    sqlx::query(
        "UPDATE lgn_ssn s SET active_space_idntfr=m.doc_space_idntfr
       FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr)
       WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND m.acnt_idntfr=s.acnt_idntfr
       AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'",
    )
}

pub(super) async fn mark_seen(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE user_acnt SET onboarding_seen_at=coalesce(onboarding_seen_at,now()) WHERE acnt_idntfr=$1 AND acnt_stts_cd='active'")
        .bind(uid)
        .execute(db)
        .await
}

pub(super) fn access_snapshot<'q>() -> Scalar<'q, String> {
    sqlx::query_scalar("SELECT md5(jsonb_build_array(a.role_cd,m.team_role_cd,m.trash_purge_yn,m.root_acl_enabled,m.doc_space_idntfr,(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.storage_id) FROM team_drive_permission p WHERE p.account_id=a.acnt_idntfr AND p.space_id=m.doc_space_idntfr))::text) FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr) JOIN doc_space_acs_authrt m USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND a.acnt_stts_cd='active' AND (m.doc_space_idntfr=s.active_space_idntfr OR s.active_space_idntfr IS NULL AND m.default_yn)")
}

pub(super) async fn token_status(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<String> {
    sqlx::query_scalar(
        "SELECT CASE WHEN max(frst_inq_dt) IS NOT NULL THEN 'verified'
         WHEN count(*)>0 THEN 'approved' ELSE 'unconnected' END
         FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2
         AND oauth_clnt_id='cibo-chatgpt' AND pkce_challenge IS NULL
         AND coalesce(rfrsh_expry_dt,expry_dt)>now()",
    )
    .bind(uid)
    .bind(space)
    .fetch_one(db)
    .await
}

pub(super) fn status<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "SELECT jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'state',
             CASE WHEN $5::text IS NULL THEN 'disabled'
              WHEN t.prcs_stts_cd='failed' OR t.idx_stts_cd='failed' THEN 'failed'
              WHEN t.prcs_stts_cd='empty' THEN 'empty'
              WHEN t.prcs_stts_cd='ready' AND t.idx_stts_cd='ready' AND t.idx_mdl_nm=$5 THEN 'ready'
              ELSE 'pending' END)
             FROM tree f LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
             WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL"
    ))
}

pub(super) fn info<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/file_info.sql")
    ))
}

pub(super) fn recent<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/recent.sql")
    ))
}

pub(super) fn chapters<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/chapters.sql")
    ))
}

pub(super) async fn lock_purge(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_purge(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt u USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND u.acnt_stts_cd='active' AND (m.team_role_cd='admin' OR m.trash_purge_yn) FOR SHARE OF m,u")
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) fn purge_entry<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',artcl_idntfr,'batch',del_grp_idntfr,'name',artcl_nm,'trashed',del_dt::text,'storage_id',storage_id,'key',s3_objt_key,'size',file_sz,'allowed',drive_root_allowed($3,$1,storage_id,'purge')) FROM doc_artcl d JOIN object_storage USING(storage_id) WHERE doc_space_idntfr=$1 AND owner_space_idntfr=$1 AND del_grp_idntfr IS NOT NULL AND up_artcl_idntfr IS NOT NULL AND ($2::uuid IS NULL OR del_grp_idntfr=$2) ORDER BY artcl_idntfr FOR UPDATE OF d")
}

pub(super) fn lock_purge_entry<'q>() -> Statement<'q> {
    sqlx::query("SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=ANY($1) AND NOT (artcl_idntfr=ANY($1)) LIMIT 1")
}

pub(super) fn storage_usage<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar("SELECT jsonb_build_object('storage_id',storage_id,'key',s3_objt_key,'size',file_sz,'owned',EXISTS(SELECT 1 FROM object_storage s WHERE s.storage_id=v.storage_id AND s.owner_space_idntfr=$2)) FROM doc_artcl_ver v WHERE artcl_idntfr=ANY($1) ORDER BY storage_id,s3_objt_key FOR UPDATE")
}

pub(super) async fn ancestors(
    db: &mut sqlx::PgConnection,
    space: i32,
    id: Uuid,
) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar("WITH RECURSIVE ancestors AS (SELECT artcl_nm,up_artcl_idntfr,0 depth FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 UNION ALL SELECT p.artcl_nm,p.up_artcl_idntfr,depth+1 FROM ancestors JOIN doc_artcl p ON p.artcl_idntfr=ancestors.up_artcl_idntfr AND p.doc_space_idntfr=$1) SELECT artcl_nm FROM ancestors ORDER BY depth DESC")
        .bind(space)
        .bind(id)
        .fetch_all(db)
        .await
}

pub(super) fn purge_policy<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar("SELECT folder_id FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2) ORDER BY folder_id FOR UPDATE")
}

pub(super) fn queue_delete<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) SELECT storage_id,key,now() FROM jsonb_to_recordset($1) AS o(storage_id integer,key text) ON CONFLICT DO NOTHING")
}

pub(super) fn purge_versions<'q>() -> Statement<'q> {
    sqlx::query("DELETE FROM doc_artcl_ver WHERE artcl_idntfr=ANY($1)")
}

pub(super) fn log_purge<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) SELECT $1,'entry.purge',artcl_idntfr FROM doc_artcl WHERE artcl_idntfr=ANY($2) AND del_grp_idntfr=artcl_idntfr")
}

pub(super) fn purge_file<'q>() -> Statement<'q> {
    sqlx::query("DELETE FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2)")
}

pub(super) fn versions<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/versions.sql"))
}

pub(super) fn mail<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/accounts.sql"))
}

pub(super) fn projects<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/projects.sql"))
}

pub(super) async fn personal_drives(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('bindingId',b.id,'folderAtGrant',b.mcp_review_label,'svnDirectory',b.directory)
                FROM personal_drive_connection d JOIN google_svn_binding b ON b.drive_id=d.id
                JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
                WHERE d.account_id=$1 AND d.provider='google' AND b.mcp_review_label IS NOT NULL
                AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id))) ORDER BY b.id")
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) fn record_count<'q>() -> Rows<'q, RecordCountRow> {
    sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql")," SELECT count(*),
                count(*) FILTER(WHERE t.idx_stts_cd='ready' AND t.idx_mdl_nm=$4 AND jsonb_array_length(t.srch_sctn_list)>0),
                count(*) FILTER(WHERE t.prcs_stts_cd IS NULL OR t.prcs_stts_cd='processing' OR (t.prcs_stts_cd='ready' AND (t.idx_stts_cd='pending' OR t.idx_mdl_nm IS DISTINCT FROM $4))),
                count(*) FILTER(WHERE t.idx_stts_cd='failed' OR t.prcs_stts_cd='failed') FROM tree LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE s3_objt_key IS NOT NULL"))
}

pub(super) type RecordCountRow = (i64, i64, i64, i64);

pub(super) fn records<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/permissions.sql")
    ))
}

pub(super) fn children<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',a.artcl_idntfr,'path',a.path,'storage',s.display_name) FROM tree a JOIN ai_folder_policy p ON p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='work' JOIN object_storage s ON s.storage_id=a.storage_id ORDER BY a.path LIMIT 101"))
}

pub(super) fn metadata<'q>() -> Rows<'q, (Value, Uuid, i32)> {
    sqlx::query_as(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/metadata.sql")
    ))
}

pub(super) fn text<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/text.sql"))
}

pub(super) async fn share_role(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar("SELECT team_role_cd='admin' FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND team_role_cd IN ('admin','editor') FOR SHARE")
        .bind(space)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) fn share_access<'q>() -> Scalar<'q, bool> {
    sqlx::query_scalar("SELECT drive_root_allowed($3,$2,storage_id,$4) FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND s3_objt_key IS NOT NULL AND del_grp_idntfr IS NULL FOR SHARE")
}

pub(super) fn list_shares<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/share-list.sql"))
}

pub(super) fn future<'q>() -> Scalar<'q, bool> {
    sqlx::query_scalar("SELECT $1::text::timestamptz>clock_timestamp()")
}

pub(super) fn create_share<'q>() -> Scalar<'q, Uuid> {
    sqlx::query_scalar(include_str!("sql/share-create.sql"))
}

pub(super) async fn revoke_share(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    file: Uuid,
    space: i32,
    uid: Uuid,
    admin: bool,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("UPDATE team_file_share SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1 AND file_id=$2 AND space_id=$3 AND (creator_id=$4 OR $5) RETURNING id")
        .bind(id)
        .bind(file)
        .bind(space)
        .bind(uid)
        .bind(admin)
        .fetch_one(db)
        .await
}

pub(super) fn guest<'q>() -> Scalar<'q, Value> {
    sqlx::query_scalar(include_str!("sql/share-guest.sql"))
}

pub(super) fn log_guest<'q>() -> Statement<'q> {
    sqlx::query("INSERT INTO team_file_share_access(share_id,action,allowed) VALUES ($1,$2,$3)")
}

pub(super) async fn types(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'active',use_yn)
     || CASE WHEN EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$1 AND role_cd='admin') THEN jsonb_build_object('terms',clsfc_term_list) ELSE '{}'::jsonb END
     FROM doc_type_def ORDER BY (doc_type_cd='unclassified'),doc_type_nm,doc_type_cd")
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn connections(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(include_str!("../../platform/sql/connections.sql"))
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn drives(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<Vec<(Uuid, String)>> {
    sqlx::query_as("SELECT id,sealed_token FROM personal_drive_connection WHERE account_id=$1 AND provider='onedrive'")
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn git(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',id,'origin',origin,'username',username) FROM gitlab_connection WHERE account_id=$1 ORDER BY origin,username")
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn labels(db: &mut sqlx::PgConnection, space: i32) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',id,'name',name,'color',color,'aliases',aliases) FROM drive_label WHERE space_id=$1 ORDER BY name")
        .bind(space)
        .fetch_all(db)
        .await
}

pub(super) async fn roots(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',a.artcl_idntfr,'storageId',s.storage_id,'name',s.display_name,'folderName',a.artcl_nm,
     'provider',coalesce(s.provider,CASE WHEN s.storage_id=1 THEN 'oci' END),'writesPaused',s.writes_paused)
     || CASE WHEN m.root_acl_enabled THEN jsonb_build_object('permissions',jsonb_build_object('read',drive_root_allowed($2,$1,a.storage_id,'read'),
      'create',drive_root_allowed($2,$1,a.storage_id,'create'),'update',drive_root_allowed($2,$1,a.storage_id,'update'),'delete',drive_root_allowed($2,$1,a.storage_id,'delete'))) ELSE '{}'::jsonb END
     FROM doc_artcl a JOIN object_storage s USING(storage_id) JOIN doc_space_acs_authrt m ON m.acnt_idntfr=$2 AND m.doc_space_idntfr=$1
     WHERE a.doc_space_idntfr=$1 AND s.owner_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL ORDER BY a.storage_id")
        .bind(space)
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn policy(db: &mut sqlx::PgConnection, space: i32) -> sqlx::Result<Value> {
    sqlx::query_scalar("SELECT jsonb_build_object('limitMiB',file_upld_lmt_mib,'maxMiB',64) FROM doc_space WHERE doc_space_idntfr=$1")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) fn verify_keywords<'q>() -> Statement<'q> {
    sqlx::query(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
    ))
}

pub(super) fn keywords<'q>(topics: bool) -> Scalar<'q, Value> {
    sqlx::query_scalar(keyword_sql(topics))
}

pub(super) async fn archive(a: &mut Actor, id: Uuid) -> Result<()> {
    for sql in [
        include_str!("sql/archive.sql"),
        include_str!("sql/prune-count.sql"),
    ] {
        sqlx::query(sql).bind(id).execute(&mut *a.tx).await?;
    }
    Ok(())
}

pub(super) fn keyword_sql(topics: bool) -> &'static str {
    if topics {
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            include_str!("../../platform/sql/topic-files.sql"),
            "SELECT jsonb_build_object('key',lower(label),'label',min(label),'count',count(DISTINCT id))
             FROM files CROSS JOIN LATERAL jsonb_array_elements_text(primary_topics) AS topic(label)
             GROUP BY lower(label) ORDER BY count(DISTINCT id) DESC,lower(label) LIMIT 20"
        )
    } else {
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            "
      SELECT jsonb_build_object('key',term.key,'label',coalesce(min(t.catalog_json->'keywords'->>(term.pos::int-1)),term.key),
        'count',count(DISTINCT f.artcl_idntfr))
      FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
      CROSS JOIN LATERAL jsonb_array_elements_text(t.catalog_json->'keywordKeys') WITH ORDINALITY AS term(key,pos)
      WHERE f.s3_objt_key IS NOT NULL AND t.catalog_rev_no=f.cn_ver_no AND ($4::uuid IS NULL OR $4=ANY(f.ids))
      GROUP BY term.key ORDER BY count(DISTINCT f.artcl_idntfr) DESC,term.key LIMIT 20"
        )
    }
}

const TICKET: &str = "SELECT t.acnt_idntfr,t.doc_space_idntfr,u.up_artcl_idntfr,u.artcl_nm,u.file_sz::bigint,u.file_sha256,j.id,m.root_acl_enabled,u.storage_id FROM mcp_upld_req u JOIN mcp_acs_tkn t ON t.tkn_idntfr=u.tkn_idntfr JOIN user_acnt a ON a.acnt_idntfr=t.acnt_idntfr JOIN doc_space_acs_authrt m ON m.acnt_idntfr=t.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr JOIN ai_job j ON j.id=u.job_id AND j.actor=t.acnt_idntfr AND j.space_id=t.doc_space_idntfr JOIN object_storage s ON s.storage_id=u.storage_id AND s.owner_space_idntfr=t.doc_space_idntfr WHERE u.req_sha256=$1 AND u.expry_dt>clock_timestamp() AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL AND t.wrt_aprv_yn AND a.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor') AND NOT s.writes_paused AND u.write_generation=s.write_generation AND j.closed_at IS NULL AND j.active_until>clock_timestamp() AND u.repl_artcl_idntfr IS NULL AND u.base_sha256 IS NULL AND drive_root_allowed(t.acnt_idntfr,t.doc_space_idntfr,u.storage_id,'create') AND ai_allowed(t.doc_space_idntfr,u.up_artcl_idntfr,'create')";

fn lock_ticket_sql() -> String {
    format!("{} FOR UPDATE OF u FOR SHARE OF t,a,m,j,s", TICKET)
}

type Ticket = (Uuid, i32, Uuid, String, i64, String, Uuid, bool, i32);
pub(super) async fn ticket(pool: &PgPool, key: &str) -> sqlx::Result<Option<Ticket>> {
    sqlx::query_as(TICKET).bind(key).fetch_optional(pool).await
}

pub(super) async fn locked_ticket(tx: &mut Tx, key: &str) -> sqlx::Result<Option<Ticket>> {
    sqlx::query_as(&lock_ticket_sql())
        .bind(key)
        .fetch_optional(&mut **tx)
        .await
}
