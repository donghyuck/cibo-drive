use crate::platform::statements::Params;
use crate::*;

pub(super) async fn create_connection(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)",params.0)
        .execute(db)
        .await
}

pub(super) async fn credentials(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
) -> sqlx::Result<(String, String, String)> {
    sqlx::query_as("SELECT address,username,sealed_password FROM personal_svn_connection WHERE id=$1 AND account_id=$2 FOR SHARE")
        .bind(id)
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) async fn history_account(
    db: &mut sqlx::PgConnection,
    folder: Uuid,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Vec<HistoryAccountRow>> {
    sqlx::query_as("SELECT c.id,c.username,c.address,c.id=p.connection_id,p.push_create OR p.push_update OR p.push_delete FROM personal_svn_connection c JOIN personal_svn_connection s ON s.address=c.address JOIN svn_folder_policy p ON p.connection_id=s.id WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3")
        .bind(folder)
        .bind(space)
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) type HistoryAccountRow = (Uuid, String, String, bool, bool);

pub(super) async fn history(
    db: &mut sqlx::PgConnection,
    folder: Uuid,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(r#"SELECT jsonb_build_object('id',id,'status',status,'message',message,'revision',revision,'created_at',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM svn_commit_review WHERE folder_id=$1 AND space_id=$2 AND actor=$3 ORDER BY created_at DESC LIMIT 20"#)
        .bind(folder)
        .bind(space)
        .bind(uid)
        .fetch_all(db)
        .await
}

pub(super) async fn lock_policy(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT 1 FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_child(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND artcl_nm=$2 AND del_grp_idntfr IS NULL",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn create_folder(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Uuid> {
    sqlx::query_scalar_with("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,storage_id,creatr_acnt_idntfr) VALUES($1,$2,$3,$4,$5) RETURNING artcl_idntfr",params.0)
        .fetch_one(db)
        .await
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

pub(super) async fn lock_folder(
    db: &mut sqlx::PgConnection,
    folder: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL")
        .bind(folder)
        .fetch_optional(db)
        .await
}

pub(super) async fn check_review(
    db: &mut sqlx::PgConnection,
    folder: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query(
        "SELECT 1 FROM svn_commit_review WHERE folder_id=$1 AND status IN ('running','uncertain')",
    )
    .bind(folder)
    .fetch_optional(db)
    .await
}

pub(super) async fn save_policy(
    db: &mut sqlx::PgConnection,
    params: Params<10>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO svn_folder_policy(folder_id,space_id,connection_id,directory,allow_create,allow_update,allow_delete,push_create,push_update,push_delete)
        VALUES($1,$2,$3,$4,$5,$6,$7,coalesce($8,false),coalesce($9,false),coalesce($10,false))
        ON CONFLICT(folder_id) DO UPDATE SET allow_create=excluded.allow_create,allow_update=excluded.allow_update,allow_delete=excluded.allow_delete,
        push_create=coalesce($8,svn_folder_policy.push_create),push_update=coalesce($9,svn_folder_policy.push_update),push_delete=coalesce($10,svn_folder_policy.push_delete)",params.0)
        .execute(db)
        .await
}

pub(super) async fn local_tree(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        r#"WITH RECURSIVE visible AS (
      SELECT a.artcl_idntfr AS id,a.up_artcl_idntfr AS parent,a.artcl_nm AS name,a.s3_objt_key IS NULL AS folder,a.cn_ver_no AS revision,a.file_sha256 AS hash,
      EXISTS(SELECT 1 FROM svn_folder_policy p WHERE p.folder_id=a.artcl_idntfr) AS nested
      FROM doc_artcl a JOIN object_storage s USING(storage_id)
      WHERE a.doc_space_idntfr=$2 AND s.owner_space_idntfr=$2 AND a.del_grp_idntfr IS NULL AND ($3 OR left(a.artcl_nm,1)<>'.')
      ), items AS (
        SELECT v.*,name::text AS path FROM visible v WHERE parent=$1
        UNION ALL SELECT v.*,i.path||'/'||v.name FROM visible v JOIN items i ON v.parent=i.id WHERE $4 AND i.folder AND NOT i.nested
      ) SELECT jsonb_build_object('id',i.id,'path',i.path,'folder',i.folder,'hash',i.hash,'revision',i.revision,'nested',i.nested,'childCount',n,'hasChildren',n>0)
      FROM items i CROSS JOIN LATERAL (SELECT count(*) AS n FROM doc_artcl child WHERE child.up_artcl_idntfr=i.id AND child.del_grp_idntfr IS NULL) c LIMIT 2001"#,params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn verify_pull(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
    folder: Uuid,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
    ))
    .bind(space)
    .bind(uid)
    .bind(false)
    .bind(folder)
    .fetch_one(db)
    .await
}

pub(super) async fn lock_pull_space(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT 1 FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn pull_target(
    db: &mut sqlx::PgConnection,
    folder: Uuid,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Option<(bool, i32)>> {
    sqlx::query_as("SELECT m.root_acl_enabled,d.storage_id FROM doc_artcl d JOIN object_storage s USING(storage_id) JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=d.doc_space_idntfr WHERE d.artcl_idntfr=$1 AND d.del_grp_idntfr IS NULL AND NOT s.writes_paused AND s.owner_space_idntfr=$2 AND d.doc_space_idntfr=$2 AND m.acnt_idntfr=$3 FOR SHARE OF s,d")
        .bind(folder)
        .bind(space)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) async fn save_baseline(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with("UPDATE svn_folder_policy SET sync_baseline=$1 WHERE folder_id=$2 AND space_id=$3 RETURNING sync_baseline",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn queue_cleanup(
    db: &PgPool,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO objt_del_wait(storage_id,s3_objt_key,del_after_dt) VALUES($2,$1,now()) ON CONFLICT DO NOTHING",params.0)
        .execute(db)
        .await
}

pub(super) async fn can_create(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<bool> {
    sqlx::query_scalar_with("SELECT drive_root_allowed($1,$2,$5,$3) FROM doc_artcl WHERE artcl_idntfr=$4 AND doc_space_idntfr=$2 AND storage_id=$5 AND s3_objt_key IS NULL AND del_grp_idntfr IS NULL FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_file(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query_with(
        "SELECT 1 FROM doc_artcl WHERE up_artcl_idntfr=$1 AND del_grp_idntfr IS NULL",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn update_file(
    db: &mut sqlx::PgConnection,
    params: Params<7>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_artcl SET s3_objt_key=$2,file_sz=$3,file_sha256=$4,cn_ver_no=cn_ver_no+1,rstr_src_ver_no=NULL WHERE artcl_idntfr=$1 AND cn_ver_no=$5 AND storage_id=$7 AND up_artcl_idntfr=$6 AND del_grp_idntfr IS NULL",params.0)
        .execute(db)
        .await
}

pub(super) async fn clear_text(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("DELETE FROM doc_artcl_txt WHERE artcl_idntfr=$1", params.0)
        .execute(db)
        .await
}

pub(super) async fn insert_file(
    db: &mut sqlx::PgConnection,
    params: Params<8>,
) -> sqlx::Result<Uuid> {
    sqlx::query_scalar_with("INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,creatr_acnt_idntfr,file_sz,file_sha256,storage_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING artcl_idntfr",params.0)
        .fetch_one(db)
        .await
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

pub(super) async fn log_change(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,$2,$3)",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn push_binding(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar_with(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT jsonb_build_object('binding',p.connection_id,'path',p.directory,'uuid',p.repository_uuid,'base',p.sync_baseline,
        'push',jsonb_build_array(p.push_create AND drive_root_allowed($2,$1,d.storage_id,'create'),p.push_update AND drive_root_allowed($2,$1,d.storage_id,'update'),p.push_delete AND drive_root_allowed($2,$1,d.storage_id,'delete')),
        'pull',jsonb_build_array(p.allow_create AND drive_root_allowed($2,$1,d.storage_id,'create'),p.allow_update AND drive_root_allowed($2,$1,d.storage_id,'update'),p.allow_delete AND drive_root_allowed($2,$1,d.storage_id,'delete')))
        FROM tree d JOIN svn_folder_policy p ON p.folder_id=d.artcl_idntfr AND p.space_id=$1
        JOIN personal_svn_connection src ON src.id=p.connection_id
        JOIN personal_svn_connection own ON own.id=$5 AND own.address=src.address AND own.account_id=$2
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=$2
        WHERE d.artcl_idntfr=$4 AND m.team_role_cd IN ('admin','editor') FOR SHARE OF p,src,own,m"),params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn changes(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(Uuid, Option<i64>, Option<String>)>> {
    sqlx::query_as_with("SELECT d.artcl_idntfr,d.file_sz::bigint,(SELECT u.user_eml_addr FROM chg_hstry h JOIN user_acnt u ON u.acnt_idntfr=h.oprtr_acnt_idntfr WHERE h.trgt_idntfr=d.artcl_idntfr ORDER BY h.chg_hstry_sn DESC LIMIT 1) FROM doc_artcl d WHERE d.doc_space_idntfr=$1 AND d.artcl_idntfr=ANY($2)",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn deleted(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<Uuid>> {
    sqlx::query_scalar_with("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND artcl_idntfr=ANY($2) AND del_grp_idntfr IS NOT NULL",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn mark_events(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE ai_event SET svn_revision=$2 WHERE file_id=$1 AND svn_revision IS NULL AND restored_at IS NULL AND after_state->>'sha256' IS NOT DISTINCT FROM $3 AND job_id IN (SELECT id FROM ai_job WHERE space_id=$4)",params.0)
        .execute(db)
        .await
}

pub(super) async fn mark_review(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE svn_commit_review SET status='done',revision=$2,completed_at=now() WHERE id=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn push_baseline(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE svn_folder_policy SET sync_baseline=$2,repository_uuid=$3 WHERE folder_id=$1",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn push_target(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<(i32, Uuid, i64)> {
    sqlx::query_as_with("SELECT storage_id,s3_objt_key,file_sz FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2 AND cn_ver_no=$3 AND del_grp_idntfr IS NULL FOR SHARE",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn update_review(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE svn_commit_review SET status='running',approved_at=now(),changes=$2 WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp()",params.0)
        .execute(db)
        .await
}

pub(super) async fn cancel_review(
    db: &PgPool,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE svn_commit_review SET status='uncertain' WHERE id=$1 AND status='running'",
        params.0,
    )
    .execute(db)
    .await
}

pub(super) async fn insert_review(
    db: &mut sqlx::PgConnection,
    params: Params<10>,
) -> sqlx::Result<(Uuid, String)> {
    sqlx::query_as_with(
        r#"INSERT INTO svn_commit_review(folder_id,space_id,actor,connection_id,binding_id,directory,repository_uuid,base_revision,message,changes)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn review_time(db: &mut sqlx::PgConnection) -> sqlx::Result<String> {
    sqlx::query_scalar(
        r#"SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn decide_review(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    folder: Uuid,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE svn_commit_review SET status='rejected' WHERE id=$1 AND folder_id=$2 AND actor=$3 AND space_id=$4 AND status='pending'")
        .bind(id)
        .bind(folder)
        .bind(uid)
        .bind(space)
        .execute(db)
        .await
}

pub(super) async fn lock_review(
    db: &mut sqlx::PgConnection,
    space: i32,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn review(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    folder: Uuid,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('connectionId',connection_id,'binding',binding_id,'dir',directory,'uuid',repository_uuid,'base',base_revision,'message',message,'changes',changes,'status',status,'valid',expires_at>now()) FROM svn_commit_review WHERE id=$1 AND folder_id=$2 AND actor=$3 AND space_id=$4 FOR UPDATE")
        .bind(id)
        .bind(folder)
        .bind(uid)
        .bind(space)
        .fetch_optional(db)
        .await
}

pub(super) async fn lock_git(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_idntfr=$1 FOR UPDATE")
        .bind(uid)
        .fetch_one(db)
        .await
}

pub(super) async fn git_account_id(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Option<Uuid>> {
    sqlx::query_scalar_with(
        "SELECT id FROM gitlab_connection WHERE account_id=$1 AND origin=$2 AND user_id=$3",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn insert_git(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO gitlab_connection(id,account_id,origin,user_id,username,sealed_token) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET username=excluded.username,sealed_token=excluded.sealed_token WHERE gitlab_connection.account_id=excluded.account_id",params.0)
        .execute(db)
        .await
}

pub(super) async fn git_account(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    uid: Uuid,
) -> sqlx::Result<(String, i64, String)> {
    sqlx::query_as("SELECT origin,user_id,sealed_token FROM gitlab_connection WHERE id=$1 AND account_id=$2 FOR SHARE")
        .bind(id)
        .bind(uid)
        .fetch_one(db)
        .await
}

fn insert_project_sql(conflict: &str) -> String {
    format!("INSERT INTO gitlab_project(connection_id,space_id,project_id,project_path) VALUES($1,$2,$3,$4) ON CONFLICT {conflict} DO UPDATE SET project_path=excluded.project_path RETURNING id")
}

pub(super) async fn configure_project(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Option<i32>> {
    sqlx::query_scalar_with("UPDATE gitlab_project p SET review_enabled=$3 FROM gitlab_connection c WHERE p.id=$1 AND (p.space_id=$2 OR p.space_id IS NULL) AND c.id=p.connection_id AND c.account_id=$4 RETURNING p.space_id",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn clear_labels(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM gitlab_project_label WHERE project=$1")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn link_label(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO gitlab_project_label(space_id,project,label) SELECT space_id,$1,id FROM drive_label WHERE space_id=$2 AND id=ANY($3::uuid[])",params.0)
        .execute(db)
        .await
}

pub(super) async fn grant(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('label',b.mcp_review_label,'directory',b.directory,'drive',d.id,
       'root',b.root_id,'folder',b.folder_id,'svn',s.id,'version',b.xmin::text,'baseline',b.baseline)
       FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id
       JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
       JOIN mcp_acs_tkn t ON t.acnt_idntfr=d.account_id JOIN doc_space_acs_authrt m USING(acnt_idntfr,doc_space_idntfr)
       WHERE b.id=$1 AND d.account_id=$2 AND d.provider='google' AND b.mcp_review_label IS NOT NULL
       AND t.tkn_sha256=$3 AND t.doc_space_idntfr=$4 AND t.expry_dt>now() AND t.pkce_challenge IS NULL
       AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id)))",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn proposal_time(db: &mut sqlx::PgConnection) -> sqlx::Result<String> {
    sqlx::query_scalar("SELECT to_char((clock_timestamp()+interval '590 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
        .fetch_one(db)
        .await
}

const EDITOR: &str = "SELECT 1 FROM doc_space_acs_authrt m JOIN user_acnt u USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND m.team_role_cd IN ('admin','editor') AND u.acnt_stts_cd='active'";

fn lock_editor_sql() -> String {
    format!("{} FOR SHARE OF m,u", EDITOR)
}

const DESTINATION: &str = concat!(include_str!("../../platform/sql/tree.sql"),"SELECT storage_id,up_artcl_idntfr IS NULL,drive_root_allowed($2,$1,storage_id,$5) FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL");

const LINK: &str =
    "SELECT connection_id,directory FROM svn_folder_policy WHERE folder_id=$1 AND space_id=$2";

fn lock_link_sql() -> String {
    format!("{} FOR UPDATE", LINK)
}

const PULL: &str = "SELECT p.connection_id,p.directory,p.allow_create,p.allow_update,p.allow_delete,p.sync_baseline
        FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=c.account_id
        JOIN user_acnt u ON u.acnt_idntfr=m.acnt_idntfr
        JOIN lgn_ssn s ON s.acnt_idntfr=c.account_id AND s.ssn_tkn_sha256=$4 AND s.expry_dt>clock_timestamp() AND s.active_space_idntfr=p.space_id
        WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3 AND u.acnt_stts_cd='active' AND m.team_role_cd IN ('editor','admin')";

fn lock_pull_sql() -> String {
    format!("{} FOR UPDATE OF p FOR SHARE OF m,u,s,c", PULL)
}

pub(super) async fn editor(a: &mut Actor) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query(EDITOR)
        .bind(a.uid)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn locked_editor(a: &mut Actor) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query(&lock_editor_sql())
        .bind(a.uid)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn link(a: &mut Actor, destination: Uuid) -> sqlx::Result<Option<(Uuid, String)>> {
    sqlx::query_as(LINK)
        .bind(destination)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn locked_link(
    a: &mut Actor,
    destination: Uuid,
) -> sqlx::Result<Option<(Uuid, String)>> {
    sqlx::query_as(&lock_link_sql())
        .bind(destination)
        .bind(a.space)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn destination(
    a: &mut Actor,
    destination: Uuid,
    action: &str,
) -> sqlx::Result<(i32, bool, bool)> {
    sqlx::query_as(DESTINATION)
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(destination)
        .bind(action)
        .fetch_one(&mut *a.tx)
        .await
}

type PullPolicy = (Uuid, String, bool, bool, bool, Value);
pub(super) async fn pull_policy(a: &mut Actor, folder: Uuid) -> sqlx::Result<Option<PullPolicy>> {
    sqlx::query_as(PULL)
        .bind(folder)
        .bind(a.space)
        .bind(a.uid)
        .bind(&a.digest)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn locked_pull_policy(
    a: &mut Actor,
    folder: Uuid,
) -> sqlx::Result<Option<PullPolicy>> {
    sqlx::query_as(&lock_pull_sql())
        .bind(folder)
        .bind(a.space)
        .bind(a.uid)
        .bind(&a.digest)
        .fetch_optional(&mut *a.tx)
        .await
}

pub(super) async fn insert_project(
    a: &mut Actor,
    conflict: &str,
    id: Uuid,
    personal: bool,
    project: i64,
    path: &str,
) -> sqlx::Result<Uuid> {
    sqlx::query_scalar(&insert_project_sql(conflict))
        .bind(id)
        .bind((!personal).then_some(a.space))
        .bind(project)
        .bind(path)
        .fetch_one(&mut *a.tx)
        .await
}
