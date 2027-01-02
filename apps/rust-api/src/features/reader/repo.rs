use crate::platform::statements::Params;
use crate::*;

pub(super) async fn covers(db: &mut sqlx::PgConnection, params: Params<7>) -> sqlx::Result<Value> {
    sqlx::query_scalar_with(concat!(include_str!("../../platform/sql/tree.sql"),"
      SELECT coalesce(jsonb_object_agg(a.artcl_idntfr,CASE WHEN $6 THEN replace(encode(t.thmb_img,'base64'),chr(10),'') END),'{}'::jsonb)
      FROM tree a JOIN unnest($4::uuid[],$5::int[]) requested(id,rev) ON a.artcl_idntfr=requested.id AND a.cn_ver_no=requested.rev
      LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub|docx|pptx|md|txt)$'
      AND EXISTS(SELECT FROM mcp_acs_tkn t WHERE t.tkn_sha256=$7 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$1
        AND t.expry_dt>now() AND t.pkce_challenge IS NULL)"),params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn limit_query(
    db: &mut sqlx::PgConnection,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(db)
        .await
}

pub(super) async fn compare(
    db: &mut sqlx::PgConnection,
    ai: bool,
    params: Params<25>,
) -> sqlx::Result<Value> {
    sqlx::query_scalar_with(book_sql(ai), params.0)
        .fetch_one(db)
        .await
}

pub(super) fn book_sql(ai: bool) -> &'static str {
    if ai {
        concat!(
            "SELECT to_jsonb(page) FROM (",
            include_str!("sql/book-mcp.sql"),
            include_str!("sql/books.sql"),
            ") page"
        )
    } else {
        concat!(
            "SELECT to_jsonb(page) FROM (",
            include_str!("sql/book-web.sql"),
            include_str!("sql/books.sql"),
            ") page"
        )
    }
}
