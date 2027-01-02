use crate::platform::statements::Params;
use crate::*;

pub(super) async fn pending_document(db: &mut sqlx::PgConnection) -> sqlx::Result<Option<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',a.artcl_idntfr,'requested',t.catalog_req_yn,'space',a.doc_space_idntfr,'manual',a.manual_doc_type,'name',a.artcl_nm,'rev',a.cn_ver_no,'segments',jsonb_array_length(t.src_sctn_list),'existing',CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json END,'key',a.s3_objt_key,'storage',a.storage_id,'size',a.file_sz,'sha',a.file_sha256)
        FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND t.prcs_stts_cd='ready'
        AND (t.catalog_req_yn OR (t.catalog_auto_yn AND t.catalog_rev_no IS NULL)) AND t.catalog_fail_rsn IS NULL
        ORDER BY t.catalog_req_yn,a.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED")
        .fetch_optional(db)
        .await
}

pub(super) async fn claim_document(
    db: &mut sqlx::PgConnection,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("UPDATE doc_artcl_txt SET catalog_req_yn=false,catalog_fail_rsn='본문을 확인할 수 없습니다.' WHERE artcl_idntfr=$1")
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn samples(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(i32, Value)>> {
    sqlx::query_as_with("SELECT i,src_sctn_list->i FROM doc_artcl_txt,unnest($2::integer[]) AS i WHERE artcl_idntfr=$1 ORDER BY array_position($2::integer[],i)",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn document_types(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<Vec<(String, Vec<String>)>> {
    sqlx::query_as("SELECT doc_type_cd,clsfc_term_list FROM doc_type_def WHERE use_yn AND doc_type_cd<>'unclassified' ORDER BY doc_type_nm,doc_type_cd")
        .fetch_all(db)
        .await
}

pub(super) async fn save_classification(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_artcl_txt t SET catalog_json=$2,catalog_rev_no=a.cn_ver_no,catalog_req_yn=false,catalog_fail_rsn=NULL FROM doc_artcl a WHERE t.artcl_idntfr=$1 AND t.artcl_idntfr=a.artcl_idntfr AND a.cn_ver_no=$3 AND a.del_grp_idntfr IS NULL",params.0)
        .execute(db)
        .await
}

pub(super) async fn cached_isbn(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<Option<Value>>> {
    sqlx::query_scalar_with(
        "SELECT record FROM catalog_isbn_lookup WHERE provider=$1 AND isbn=$2 AND expires_at>now()",
        params.0,
    )
    .fetch_optional(db)
    .await
}

pub(super) async fn cache_isbn(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO catalog_isbn_lookup(provider,isbn,record,expires_at) VALUES($1,$2,$3,now()+CASE WHEN $3::jsonb IS NULL THEN interval '1 day' ELSE interval '30 days' END) ON CONFLICT(provider,isbn) DO UPDATE SET record=excluded.record,expires_at=excluded.expires_at",params.0)
        .execute(db)
        .await
}

pub(super) async fn isbn_segments(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<Vec<(i32, Value)>> {
    sqlx::query_as_with("SELECT (n-1)::int,part FROM doc_artcl_txt t CROSS JOIN LATERAL jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS e(part,n)
      WHERE t.artcl_idntfr=$1 AND (n<=12 OR part->>'text' ~* 'isbn|97[89][0-9 -]{10,}') ORDER BY n LIMIT 60",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn isbn_enabled(db: &mut sqlx::PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT enabled FROM catalog_isbn_setting WHERE singleton")
        .fetch_one(db)
        .await
}

pub(super) async fn verify_editor(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND team_role_cd='admin' FOR SHARE")
        .bind(space)
        .bind(uid)
        .fetch_optional(db)
        .await
}

pub(super) async fn drive_access(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<bool> {
    sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT drive_root_allowed($2,$1,storage_id,'update') FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NOT NULL"))
        .bind(space)
        .bind(uid)
        .bind(false)
        .bind(id)
        .fetch_one(db)
        .await
}

pub(super) async fn save_catalog(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("UPDATE doc_artcl SET manual_doc_type=$3,project_nm=normalize($4::text,NFC) WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 AND del_grp_idntfr IS NULL AND ($3::text IS NULL OR manual_doc_type=$3 OR EXISTS(SELECT 1 FROM doc_type_def WHERE doc_type_cd=$3 AND use_yn))",params.0)
        .execute(db)
        .await
}

pub(super) async fn read_catalog(
    db: &mut sqlx::PgConnection,
    space: i32,
    uid: Uuid,
    id: Uuid,
) -> sqlx::Result<Value> {
    sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT jsonb_build_object('name',f.artcl_nm,'revision',f.cn_ver_no,'type',coalesce(f.manual_doc_type,CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json->>'type' END,CASE WHEN lower(f.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified'),'manualType',f.manual_doc_type,'project',d.project_nm,'catalog',CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json END,'queued',coalesce(t.catalog_req_yn,false),'catalogError',t.catalog_fail_rsn,'canReprocess',coalesce(t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0,false)) FROM tree f JOIN doc_artcl d USING(artcl_idntfr) LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL"))
        .bind(space)
        .bind(uid)
        .bind(false)
        .bind(id)
        .fetch_one(db)
        .await
}

pub(super) async fn normalize_terms(
    db: &mut sqlx::PgConnection,
    params: Params<1>,
) -> sqlx::Result<String> {
    sqlx::query_scalar_with("SELECT normalize($1::text,NFC)", params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn verify_related(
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

pub(super) async fn related_books(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        concat!(
            "SELECT to_jsonb(x) FROM (",
            include_str!("../../platform/sql/tree.sql"),
            include_str!("../../platform/sql/topic-files.sql"),
            include_str!("sql/relations.sql"),
            ") x"
        ),
        params.0,
    )
    .fetch_all(db)
    .await
}

pub(super) async fn topic_savepoint(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SAVEPOINT topic_usage").execute(db).await
}

pub(super) async fn store_topics(
    db: &mut sqlx::PgConnection,
    params: Params<7>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(include_str!("sql/topic-usage.sql"), params.0)
        .execute(db)
        .await
}

pub(super) async fn rollback_topics(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("ROLLBACK TO SAVEPOINT topic_usage")
        .execute(db)
        .await
}

pub(super) async fn release_topics(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("RELEASE SAVEPOINT topic_usage")
        .execute(db)
        .await
}

pub(super) async fn topic_samples(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(i32, Value)>> {
    sqlx::query_as_with("SELECT i,src_sctn_list->i FROM doc_artcl_txt,unnest($2::integer[]) i WHERE artcl_idntfr=$1 ORDER BY i",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn narrative_samples(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<(String, bool)>> {
    sqlx::query_as_with("WITH rules AS (SELECT r->>'label' AS label, r->>'body' AS pattern, lower($1::text) ~ (r->>'title') AS named, ord
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS source(r,ord))
        SELECT label,named FROM rules WHERE named OR (SELECT count(*) FROM unnest($3::text[]) s WHERE lower(s) ~ pattern)>=2
        ORDER BY named DESC,ord LIMIT 5",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn headings(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(i32, Value)>> {
    sqlx::query_as_with("WITH heads AS (
          SELECT ord::int-1 AS idx FROM doc_artcl_txt t, jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS e(part,ord)
          WHERE t.artcl_idntfr=$1 AND part->>'chapterTitle' ~ $2 ORDER BY ord LIMIT 96),
          positions AS (SELECT DISTINCT idx+delta AS i FROM heads CROSS JOIN generate_series(0,3) delta)
          SELECT i,t.src_sctn_list->i FROM positions,doc_artcl_txt t WHERE t.artcl_idntfr=$1 AND i<jsonb_array_length(t.src_sctn_list) ORDER BY i",params.0)
        .fetch_all(db)
        .await
}
