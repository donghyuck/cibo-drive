use crate::*;
use records::{mail, projects, text, versions};

pub fn reads() -> Router<App> {
    Router::new()
        .route("/api/keywords", get(keywords))
        .route("/api/upload-policy", get(policy))
        .route("/api/document-types", get(types))
        .route("/api/storage-roots", get(roots))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/keywords", get(keywords))
        .route("/api/upload-policy", get(policy))
        .route("/api/files/{id}/versions", get(history))
        .route("/api/files/{id}/versions/restore", post(files::restore))
        .route("/api/files/{id}/text", get(read))
        .route("/api/document-types", get(types))
        .route("/api/personal-mail", get(accounts).post(mailbox::register))
        .route("/api/personal-drives", get(drives))
        .route("/api/personal-drives/auth-notices", get(notices))
        .route("/api/gitlab", get(git))
        .route("/api/storage-roots", get(roots))
}
async fn history(
    State(app): State<App>,
    h: HeaderMap,
    Path(file): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(versions(&mut a, file, false).await?))
}
#[derive(Deserialize)]
struct Offset {
    #[serde(default)]
    offset: i64,
}
async fn read(
    State(app): State<App>,
    h: HeaderMap,
    Path(file): Path<Uuid>,
    Query(q): Query<Offset>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    let v = text(&mut a, file, &json!({"offset":q.offset}), false).await?;
    Ok((
        if v["status"] == "processing" {
            Code::ACCEPTED
        } else {
            Code::OK
        },
        Json(v),
    )
        .into_response())
}
async fn types(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = management::catalog_user(&app, &h).await?;
    Ok(Json(sqlx::query_scalar("SELECT jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'active',use_yn)
     || CASE WHEN EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$1 AND role_cd='admin') THEN jsonb_build_object('terms',clsfc_term_list) ELSE '{}'::jsonb END
     FROM doc_type_def ORDER BY (doc_type_cd='unclassified'),doc_type_nm,doc_type_cd").bind(a.uid).fetch_all(&mut *a.tx).await?))
}
pub fn configured() -> bool {
    env::var("CIBO_STORAGE_MASTER_KEY")
        .is_ok_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}
async fn accounts(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut v = mail(&mut a, false).await?;
    v["configured"] = json!(configured());
    Ok(Json(v))
}
async fn connections(a: &mut management::Account) -> Result<Vec<Value>> {
    Ok(
        sqlx::query_scalar(include_str!("../../platform/sql/connections.sql"))
            .bind(a.uid)
            .fetch_all(&mut *a.tx)
            .await?,
    )
}
async fn drives(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let providers = ["onedrive", "google", "mybox"]
        .map(|id| json!({"id":id,"configured":cloud_auth::enabled(id)}));
    let mut items = connections(&mut a).await?;
    let credentials:Vec<(Uuid,String)>=sqlx::query_as("SELECT id,sealed_token FROM personal_drive_connection WHERE account_id=$1 AND provider='onedrive'").bind(a.uid).fetch_all(&mut *a.tx).await?;
    for (id, sealed) in credentials {
        let aad = cloud_auth::context(cloud_auth::MS, a.uid, id);
        if let Ok(raw) = cloud_auth::open(&aad, &sealed) {
            if let Ok(t) = serde_json::from_str::<Value>(&raw) {
                if let Some(v) = items.iter_mut().find(|v| v["id"] == id.to_string()) {
                    v["writeAccess"] =
                        json!(t.get("scope").is_none() || cloud_auth::writable(cloud_auth::MS, &t));
                }
            }
        }
    }
    a.tx.commit().await?;
    let mut account = management::member(&app, &h, false).await?;
    items.extend(mybox::list(&mut account).await?);
    Ok(Json(json!({"providers":providers,"connections":items})))
}
async fn notices(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = management::member(&app, &h, false).await?;
    Ok(Json(connections(&mut a).await?.into_iter().filter(|d|d["auth"]["state"]!="ok")
      .map(|d|json!({"id":d["id"],"provider":d["provider"],"rootName":d["rootName"],"auth":d["auth"]})).collect()))
}
async fn git(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let accounts:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'origin',origin,'username',username) FROM gitlab_connection WHERE account_id=$1 ORDER BY origin,username").bind(a.uid).fetch_all(&mut *a.tx).await?;
    let labels:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'name',name,'color',color,'aliases',aliases) FROM drive_label WHERE space_id=$1 ORDER BY name").bind(a.space).fetch_all(&mut *a.tx).await?;
    Ok(Json(
        json!({"accounts":accounts,"labels":labels,"projects":projects(&mut a,false).await?,"configured":configured(),"hasTeam":true,"origins":repositories::origins("GITLAB")}),
    ))
}
async fn roots(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(root_list(&mut a).await?))
}
pub async fn root_list(a: &mut Actor) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar("SELECT jsonb_build_object('id',a.artcl_idntfr,'storageId',s.storage_id,'name',s.display_name,'folderName',a.artcl_nm,
     'provider',coalesce(s.provider,CASE WHEN s.storage_id=1 THEN 'oci' END),'writesPaused',s.writes_paused)
     || CASE WHEN m.root_acl_enabled THEN jsonb_build_object('permissions',jsonb_build_object('read',drive_root_allowed($2,$1,a.storage_id,'read'),
      'create',drive_root_allowed($2,$1,a.storage_id,'create'),'update',drive_root_allowed($2,$1,a.storage_id,'update'),'delete',drive_root_allowed($2,$1,a.storage_id,'delete'))) ELSE '{}'::jsonb END
     FROM doc_artcl a JOIN object_storage s USING(storage_id) JOIN doc_space_acs_authrt m ON m.acnt_idntfr=$2 AND m.doc_space_idntfr=$1
     WHERE a.doc_space_idntfr=$1 AND s.owner_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL ORDER BY a.storage_id")
     .bind(a.space).bind(a.uid).fetch_all(&mut *a.tx).await?)
}

async fn policy(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    Ok(Json(sqlx::query_scalar("SELECT jsonb_build_object('limitMiB',file_upld_lmt_mib,'maxMiB',64) FROM doc_space WHERE doc_space_idntfr=$1").bind(a.space).fetch_one(&mut *a.tx).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeywordQuery {
    topics: Option<String>,
    folder_id: Option<Uuid>,
}
async fn keywords(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<KeywordQuery>,
) -> Result<Response> {
    let mut a = actor(&app, &h, false).await?;
    if let Some(folder) = q.folder_id {
        sqlx::query(concat!(
            include_str!("../../platform/sql/tree.sql"),
            "SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
        ))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(folder)
        .fetch_one(&mut *a.tx)
        .await?;
    }
    let sql = if q.topics.as_deref() == Some("1") {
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
    };
    let terms: Vec<Value> = sqlx::query_scalar(sql)
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(q.folder_id)
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(([("cache-control", "private, no-store")], Json(terms)).into_response())
}
