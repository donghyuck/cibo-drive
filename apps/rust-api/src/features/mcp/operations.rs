use crate::*;
use axum::extract::MatchedPath;
use cloud_auth::{bad, denied};
use management::{member, Account};

async fn admin(app: &Server, h: &HeaderMap) -> Result<(Account, i32)> {
    let a = member(app, h, true).await?;
    let space = a.space.ok_or_else(denied)?;
    Ok((a, space))
}
async fn usage(a: &mut Account, space: i32, daily: bool) -> Result<Vec<Value>> {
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
async fn stats(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let (mut a, s) = admin(&app, &h).await?;
    let totals = usage(&mut a, s, false).await?;
    let daily = usage(&mut a, s, true).await?;
    Ok(Json(json!({"usage":totals,"daily":daily})))
}
#[derive(Deserialize)]
struct Options {
    root: Option<Uuid>,
    status: Option<String>,
    view: Option<String>,
    offset: Option<i32>,
    limit: Option<i32>,
}
async fn list(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Query(q): Query<Options>,
) -> Result<Json<Value>> {
    let team = route.as_str() == "/api/team/indexing";
    let mut a = if team {
        let role = actor(&app, &h, false).await?;
        Account {
            uid: role.uid,
            space: Some(role.space),
            tx: role.tx,
        }
    } else {
        member(&app, &h, true).await?
    };
    let space = a.space.ok_or_else(denied)?;
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(50);
    let filters = q
        .status
        .map(|s| s.split(',').map(str::to_owned).collect::<Vec<_>>());
    if !(0..=2147483597).contains(&offset)
        || !matches!(limit, 20 | 50 | 100)
        || filters.as_ref().is_some_and(|f| {
            f.len() > 15
                || f.iter().any(|s| {
                    !matches!(
                        s.as_str(),
                        "ready"
                            | "pending"
                            | "extracting"
                            | "splitting"
                            | "model_changed"
                            | "failed"
                            | "extraction_failed"
                            | "empty"
                            | "missing"
                            | "disabled"
                            | "unindexed"
                            | "ocr"
                            | "hwp"
                            | "archive"
                            | "encrypted"
                    )
                })
        })
    {
        return Err(bad());
    }
    let model = rag::enabled().then(rag::model_id);
    let mut v: Value = sqlx::query_scalar(include_str!("sql/index-list.sql"))
        .bind(space)
        .bind(&model)
        .bind(offset)
        .bind(q.root)
        .bind(if team { Some(cookie(&h)?) } else { None })
        .bind(limit + 1)
        .bind(filters)
        .fetch_one(&mut *a.tx)
        .await?;
    if v["allowed"] != true {
        return Err(denied());
    }
    if v["root_exists"] != true {
        return Err(Error(Code::NOT_FOUND));
    }
    let rows = v["entries"].as_array_mut().ok_or_else(bad)?;
    let next = (rows.len() > limit as usize).then_some(offset as i64 + limit as i64);
    rows.truncate(limit as usize);
    let mut result = json!({"enabled":model.is_some(),"currentModel":model,"roots":v["roots"],"totals":v["totals"],"entries":v["entries"],"nextOffset":next});
    if !team && q.view.as_deref() != Some("index") {
        result["usage"] = json!(usage(&mut a, space, false).await?);
        result["isbnEnrichment"] = json!(
            sqlx::query_scalar::<_, bool>(
                "SELECT enabled FROM catalog_isbn_setting WHERE singleton"
            )
            .fetch_one(&mut *a.tx)
            .await?
        );
    }
    Ok(Json(result))
}
async fn isbn(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let (mut a, _) = admin(&app, &h).await?;
    let enabled = v["enabled"]
        .as_bool()
        .filter(|_| v.as_object().is_some_and(|m| m.len() == 1))
        .ok_or_else(bad)?;
    sqlx::query("UPDATE catalog_isbn_setting SET enabled=$1 WHERE singleton")
        .bind(enabled)
        .execute(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(v))
}
async fn retry(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let (mut a, s) = admin(&app, &h).await?;
    let (update,cond)=match v["stage"].as_str(){
 Some("extraction")=>("prcs_stts_cd='processing',fail_rsn=NULL","t.prcs_stts_cd='failed' AND coalesce(t.fail_rsn,'') NOT IN ('암호화된 문서입니다.','암호화된 PDF입니다.')"),
 Some("index") if rag::enabled()=>("idx_stts_cd='pending',idx_fail_rsn=NULL","t.idx_stts_cd='failed'"),
 Some("index")=>return Err(Error(Code::SERVICE_UNAVAILABLE)),
 _=>return Err(bad())};
    let count=sqlx::query(&format!("UPDATE doc_artcl_txt t SET {update} FROM doc_artcl a JOIN object_storage o ON o.storage_id=a.storage_id AND o.owner_space_idntfr=a.doc_space_idntfr
 WHERE t.artcl_idntfr=$1 AND a.artcl_idntfr=t.artcl_idntfr AND a.doc_space_idntfr=$2 AND a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND {cond}")).bind(id).bind(s).execute(&mut *a.tx).await?.rows_affected();
    if count != 1 {
        return Err(Error(Code::CONFLICT));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/admin/catalog/bibliography-candidates",
            get(bibliography),
        )
        .route("/api/admin/catalog/reprocess", get(status).post(refresh))
        .route("/api/admin/indexing/reprocess", post(batch))
        .route("/api/admin/indexing", get(list))
        .route("/api/team/indexing", get(list))
        .route("/api/admin/indexing/usage", get(stats))
        .route("/api/admin/indexing/isbn-enrichment", post(isbn))
        .route("/api/admin/indexing/{id}/retry", post(retry))
}

async fn catalog(app: &Server, h: &HeaderMap) -> Result<Actor> {
    let mut a = actor(app, h, false).await?;
    if !sqlx::query_scalar::<_, bool>(
        "SELECT role_cd='admin' AND acnt_stts_cd='active' FROM user_acnt WHERE acnt_idntfr=$1",
    )
    .bind(a.uid)
    .fetch_one(&mut *a.tx)
    .await?
    {
        return Err(denied());
    }
    Ok(a)
}
#[derive(Deserialize)]
struct Format {
    format: String,
    limit: Option<i32>,
}
async fn bibliography(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Format>,
) -> Result<Json<Value>> {
    let mut a = catalog(&app, &h).await?;
    let limit = q.limit.unwrap_or(5);
    if !matches!(q.format.as_str(), "epub" | "pdf") || !(1..=30).contains(&limit) {
        return Err(bad());
    }
    let candidates:Vec<Value>=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',f.artcl_idntfr,'name',f.artcl_nm,'revision',f.cn_ver_no,'location',f.path[1:cardinality(f.path)-1])
 FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
 WHERE f.s3_objt_key IS NOT NULL AND lower(right(f.artcl_nm,length($4)+1))='.'||$4 AND t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0
 AND NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL AND (t.catalog_rev_no IS DISTINCT FROM f.cn_ver_no OR NOT coalesce(t.catalog_json ? 'bibliography',false))
 ORDER BY f.reg_dt,f.artcl_idntfr LIMIT $5")).bind(a.space).bind(a.uid).bind(false).bind(q.format).bind(limit).fetch_all(&mut *a.tx).await?;
    Ok(Json(json!({"candidates":candidates})))
}
fn validate(mut ids: Vec<Uuid>) -> Result<Vec<Uuid>> {
    if !(1..=30).contains(&ids.len()) {
        return Err(bad());
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}
#[derive(Deserialize)]
struct Status {
    ids: String,
}
async fn status(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Status>,
) -> Result<Json<Value>> {
    let mut a = catalog(&app, &h).await?;
    let ids = validate(
        q.ids
            .split(',')
            .map(|s| s.parse().map_err(|_| bad()))
            .collect::<Result<Vec<Uuid>>>()?,
    )?;
    let (pending,failed,completed):(i64,i64,i64)=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql")," SELECT count(*) FILTER(WHERE t.catalog_req_yn),count(*) FILTER(WHERE t.catalog_fail_rsn IS NOT NULL),
 count(*) FILTER(WHERE NOT t.catalog_req_yn AND t.catalog_fail_rsn IS NULL AND t.catalog_rev_no=a.cn_ver_no)
 FROM tree a JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE a.s3_objt_key IS NOT NULL AND a.artcl_idntfr=ANY($4)")).bind(a.space).bind(a.uid).bind(false).bind(&ids).fetch_one(&mut *a.tx).await?;
    Ok(Json(
        json!({"pending":pending,"failed":failed,"completed":completed,"unavailable":ids.len() as i64-pending-failed-completed}),
    ))
}
async fn refresh(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    let mut a = catalog(&app, &h).await?;
    let ids = validate(serde_json::from_value(v["fileIds"].clone()).map_err(|_| bad())?)?;
    let rows:Vec<(Uuid,bool,bool)>=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql")," SELECT f.artcl_idntfr,drive_root_allowed($2,$1,f.storage_id,'update'),coalesce(t.ready,false)
 FROM tree f LEFT JOIN LATERAL (SELECT x.prcs_stts_cd='ready' AND jsonb_array_length(x.src_sctn_list)>0 ready FROM doc_artcl_txt x WHERE x.artcl_idntfr=f.artcl_idntfr FOR UPDATE) t ON true
 WHERE f.s3_objt_key IS NOT NULL AND f.artcl_idntfr=ANY($4) ORDER BY f.artcl_idntfr")).bind(a.space).bind(a.uid).bind(false).bind(&ids).fetch_all(&mut *a.tx).await?;
    if rows.len() != ids.len() {
        return Err(Error(Code::NOT_FOUND));
    }
    let mut queued = vec![];
    let mut unavailable = vec![];
    for (id, write, ready) in rows {
        if !write {
            return Err(denied());
        }
        if ready {
            queued.push(id)
        } else {
            unavailable.push(id)
        }
    }
    sqlx::query("UPDATE doc_artcl_txt SET catalog_req_yn=true,catalog_fail_rsn=NULL WHERE artcl_idntfr=ANY($1)").bind(&queued).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok((
        Code::ACCEPTED,
        Json(json!({"queued":queued,"unavailable":unavailable})),
    )
        .into_response())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    items: Vec<Item>,
    root: Option<Uuid>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: Uuid,
    revision: i32,
    status: String,
}
async fn batch(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Json<Value>> {
    let (mut a, s) = admin(&app, &h).await?;
    let b: Batch = serde_json::from_value(v.clone()).map_err(|_| bad())?;
    let mut unique = std::collections::HashSet::new();
    if !(1..=500).contains(&b.items.len())
        || b.items.iter().any(|i| {
            !unique.insert(i.id)
                || i.revision < 0
                || !matches!(
                    i.status.as_str(),
                    "extraction_failed" | "failed" | "unindexed"
                )
        })
    {
        return Err(bad());
    }
    sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
        .bind(s)
        .fetch_one(&mut *a.tx)
        .await?;
    let queued:i64=sqlx::query_scalar("WITH RECURSIVE tree AS (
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
 SELECT (SELECT count(*) FROM added)+(SELECT count(*) FROM retried)+(SELECT count(*) FROM indexed)").bind(s).bind(b.root).bind(&v["items"]).bind(rag::enabled()).fetch_one(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Json(
        json!({"queued":queued,"skipped":b.items.len() as i64-queued}),
    ))
}
