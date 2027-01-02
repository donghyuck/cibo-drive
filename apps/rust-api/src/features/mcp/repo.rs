use crate::platform::statements::Params;
use crate::*;

pub(super) async fn search(
    db: &mut sqlx::PgConnection,
    params: Params<8>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            include_str!("sql/search.sql")
        ),
        params.0,
    )
    .fetch_all(db)
    .await
}

pub(super) async fn cards(
    db: &mut sqlx::PgConnection,
    params: Params<10>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            include_str!("../../platform/sql/topic-files.sql"),
            include_str!("sql/search-cards.sql")
        ),
        params.0,
    )
    .fetch_all(db)
    .await
}

pub(super) async fn approval(db: &mut sqlx::PgConnection, digest: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT wrt_aprv_yn FROM mcp_acs_tkn WHERE tkn_sha256=$1")
        .bind(digest)
        .fetch_one(db)
        .await
}

pub(super) async fn tools(db: &mut sqlx::PgConnection) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(include_str!("sql/types.sql"))
        .fetch_all(db)
        .await
}

pub(super) async fn list_files(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar_with(
        concat!(
            include_str!("../../platform/sql/tree.sql"),
            include_str!("sql/folder.sql")
        ),
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn catalog_entries(
    db: &mut sqlx::PgConnection,
    params: Params<7>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with(include_str!("sql/index-list.sql"), params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn isbn_enabled(db: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT enabled FROM catalog_isbn_setting WHERE singleton")
        .fetch_one(db)
        .await
}

pub(super) async fn set_isbn(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(
        "UPDATE catalog_isbn_setting SET enabled=$1 WHERE singleton",
        params.0,
    )
    .execute(db)
    .await
}

fn retry_job_sql(update: &str, cond: &str) -> String {
    format!("UPDATE doc_artcl_txt t SET {update} FROM doc_artcl a JOIN object_storage o ON o.storage_id=a.storage_id AND o.owner_space_idntfr=a.doc_space_idntfr
 WHERE t.artcl_idntfr=$1 AND a.artcl_idntfr=t.artcl_idntfr AND a.doc_space_idntfr=$2 AND a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND {cond}")
}

pub(super) async fn catalog_access(db: &mut sqlx::PgConnection, uid: Uuid) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT role_cd='admin' AND acnt_stts_cd='active' FROM user_acnt WHERE acnt_idntfr=$1",
    )
    .bind(uid)
    .fetch_one(db)
    .await
}

pub(super) async fn bibliography(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'revision',f.cn_ver_no,'location',f.path[1:cardinality(f.path)-1])
 FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
 WHERE f.s3_objt_key IS NOT NULL AND lower(right(f.artcl_nm,length($4)+1))='.'||$4 AND t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0
 AND NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL AND (t.catalog_rev_no IS DISTINCT FROM f.cn_ver_no OR NOT coalesce(t.catalog_json ? 'bibliography',false))
 ORDER BY f.reg_dt,f.artcl_idntfr LIMIT $5"),params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn catalog_status(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<(i64, i64, i64)> {
    sqlx::query_as_with(concat!(include_str!("../../platform/sql/tree.sql")," SELECT count(*) FILTER(WHERE t.catalog_req_yn),count(*) FILTER(WHERE t.catalog_fail_rsn IS NOT NULL),
 count(*) FILTER(WHERE NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL AND t.catalog_rev_no=a.cn_ver_no)
 FROM tree a JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE a.s3_objt_key IS NOT NULL AND a.artcl_idntfr=ANY($4)"),params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn refresh_candidates(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<(Uuid, bool, bool)>> {
    sqlx::query_as_with(concat!(include_str!("../../platform/sql/tree.sql")," SELECT f.artcl_idntfr,drive_root_allowed($2,$1,f.storage_id,'update'),coalesce(t.ready,false)
 FROM tree f LEFT JOIN LATERAL (SELECT x.prcs_stts_cd='ready' AND jsonb_array_length(x.src_sctn_list)>0 ready FROM doc_artcl_txt x WHERE x.artcl_idntfr=f.artcl_idntfr FOR UPDATE) t ON true
 WHERE f.s3_objt_key IS NOT NULL AND f.artcl_idntfr=ANY($4) ORDER BY f.artcl_idntfr"),params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn refresh_document(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_artcl_txt SET catalog_req_yn=true,catalog_fail_rsn=NULL WHERE artcl_idntfr=ANY($1)",params.0)
        .execute(db)
        .await
}

pub(super) async fn lock_space(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<sqlx::postgres::PgRow> {
    sqlx::query_with(
        "SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE",
        params.0,
    )
    .fetch_one(db)
    .await
}

pub(super) async fn batch_candidates(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<i64> {
    sqlx::query_scalar_with("WITH RECURSIVE tree AS (
 SELECT d.artcl_idntfr id,d.cn_ver_no revision,d.artcl_nm name,d.s3_objt_key object FROM doc_artcl d JOIN object_storage o USING(storage_id)
 WHERE d.doc_space_idntfr=$1 AND o.owner_space_idntfr=$1 AND d.up_artcl_idntfr IS NULL AND d.del_grp_idntfr IS NULL AND ($2::uuid IS NULL OR d.artcl_idntfr=$2)
 UNION ALL SELECT d.artcl_idntfr,d.cn_ver_no,d.artcl_nm,d.s3_objt_key FROM tree t JOIN doc_artcl d ON d.up_artcl_idntfr=t.id JOIN object_storage o USING(storage_id)
 WHERE d.doc_space_idntfr=$1 AND o.owner_space_idntfr=$1 AND d.del_grp_idntfr IS NULL),
 chosen AS (SELECT i.id,i.status FROM jsonb_to_recordset($3) AS i(id uuid,status text,revision integer) JOIN tree t USING(id,revision)
 WHERE t.object IS NOT NULL AND lower(t.name) ~ '[.](pdf|docx|pptx|txt|md|epub|xlsx|xlsm|csv|hwpx)$'),
 added AS (INSERT INTO doc_artcl_txt(artcl_idntfr) SELECT id FROM chosen WHERE status='unindexed' ON CONFLICT DO NOTHING RETURNING 1),
 retried AS (UPDATE doc_artcl_txt SET prcs_stts_cd='processing',fail_rsn=NULL WHERE artcl_idntfr IN (SELECT id FROM chosen WHERE status='extraction_failed') AND prcs_stts_cd='failed'
 AND coalesce(fail_rsn,'') NOT IN ('암호화된 문서입니다.','암호화된 PDF입니다.') RETURNING 1),
 indexed AS (UPDATE doc_artcl_txt SET idx_stts_cd='pending',idx_fail_rsn=NULL WHERE $4 AND artcl_idntfr IN (SELECT id FROM chosen WHERE status='failed') AND prcs_stts_cd='ready' AND srch_sctn_list IS NOT NULL AND idx_stts_cd='failed' RETURNING 1)
 SELECT (SELECT count(*) FROM added)+(SELECT count(*) FROM retried)+(SELECT count(*) FROM indexed)",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn usage(
    a: &mut management::Account,
    space: i32,
    daily: bool,
) -> Result<Vec<Value>> {
    let fields="provider_nm provider,mdl_nm model,dimension_cnt dimensions,usage_type_cd purpose,
 request_cnt::text requests,token_cnt::text tokens,unknown_token_cnt::text unknown,priced_request_cnt::text priced,cost_usd::text usd";
    let query = if daily {
        format!("SELECT to_jsonb(x) FROM (SELECT (now() AT TIME ZONE 'Asia/Seoul')::date-usage_day AS age,usage_day::text AS day,{fields} FROM embed_daily_usage
 WHERE doc_space_idntfr=$1 AND usage_day BETWEEN (now() AT TIME ZONE 'Asia/Seoul')::date-29 AND (now() AT TIME ZONE 'Asia/Seoul')::date ORDER BY usage_day) x")
    } else {
        format!("SELECT to_jsonb(x) FROM (SELECT {fields},to_char(first_use_dt AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS since FROM embed_use_stats WHERE doc_space_idntfr=$1 ORDER BY provider_nm,mdl_nm,dimension_cnt,usage_type_cd) x")
    };
    Ok(sqlx::query_scalar(&query)
        .bind(space)
        .fetch_all(&mut *a.tx)
        .await?)
}

pub(super) async fn retry_job(
    a: &mut management::Account,
    update: &str,
    cond: &str,
    id: Uuid,
    s: i32,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query(&retry_job_sql(update, cond))
        .bind(id)
        .bind(s)
        .execute(&mut *a.tx)
        .await
}
