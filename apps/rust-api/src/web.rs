use super::*;
use records::{mail,versions,text,projects};

pub fn routes()->Router<App>{
    Router::new()
      .route("/api/upload-policy",get(policy))
      .route("/api/files/{id}/versions",get(history))
      .route("/api/files/{id}/text",get(read))
      .route("/api/document-types",get(types))
      .route("/api/personal-mail",get(accounts))
      .route("/api/personal-drives",get(drives))
      .route("/api/personal-drives/auth-notices",get(notices))
      .route("/api/gitlab",get(git))
      .route("/api/storage-roots",get(roots))
}
async fn history(State(app):State<App>,h:HeaderMap,Path(file):Path<Uuid>)->Result<Json<Value>>{
    let mut a=actor(&app,&h,false).await?;
    Ok(Json(versions(&mut a,file,false).await?))
}
#[derive(Deserialize)]
struct Offset {#[serde(default)]offset:i64}
async fn read(State(app):State<App>,h:HeaderMap,Path(file):Path<Uuid>,Query(q):Query<Offset>)->Result<Response>{
    let mut a=actor(&app,&h,false).await?;
    let v=text(&mut a,file,&json!({"offset":q.offset}),false).await?;
    Ok((if v["status"]=="processing"{Code::ACCEPTED}else{Code::OK},Json(v)).into_response())
}
async fn types(State(app):State<App>,h:HeaderMap)->Result<Json<Vec<Value>>>{
    let mut a=actor(&app,&h,false).await?;
    Ok(Json(sqlx::query_scalar("SELECT jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'active',use_yn)
     || CASE WHEN EXISTS(SELECT FROM user_acnt WHERE acnt_idntfr=$1 AND role_cd='admin') THEN jsonb_build_object('terms',clsfc_term_list) ELSE '{}'::jsonb END
     FROM doc_type_def ORDER BY (doc_type_cd='unclassified'),doc_type_nm,doc_type_cd").bind(a.uid).fetch_all(&mut *a.tx).await?))
}
fn configured()->bool{
    env::var("CIBO_STORAGE_MASTER_KEY").is_ok_and(|s|s.len()==64&&s.bytes().all(|c|c.is_ascii_hexdigit()))
}
async fn accounts(State(app):State<App>,h:HeaderMap)->Result<Json<Value>>{
    let mut a=actor(&app,&h,false).await?;
    let mut v=mail(&mut a,false).await?;
    v["configured"]=json!(configured());
    Ok(Json(v))
}
async fn connections(a:&mut Actor)->Result<Vec<Value>>{
    Ok(sqlx::query_scalar(include_str!("connections.sql")).bind(a.uid).fetch_all(&mut *a.tx).await?)
}
async fn drives(State(app):State<App>,h:HeaderMap)->Result<Json<Value>>{
    let mut a=actor(&app,&h,false).await?;
    let providers=["onedrive","google","mybox"].map(|id|json!({"id":id,"configured":false}));
    Ok(Json(json!({"providers":providers,"connections":connections(&mut a).await?})))
}
async fn notices(State(app):State<App>,h:HeaderMap)->Result<Json<Vec<Value>>>{
    let mut a=actor(&app,&h,false).await?;
    Ok(Json(connections(&mut a).await?.into_iter().filter(|d|d["auth"]["state"]!="ok")
      .map(|d|json!({"id":d["id"],"provider":d["provider"],"rootName":d["rootName"],"auth":d["auth"]})).collect()))
}
async fn git(State(app):State<App>,h:HeaderMap)->Result<Json<Value>>{
    let mut a=actor(&app,&h,false).await?;
    let accounts:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'origin',origin,'username',username) FROM gitlab_connection WHERE account_id=$1 ORDER BY origin,username").bind(a.uid).fetch_all(&mut *a.tx).await?;
    let labels:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'name',name,'color',color,'aliases',aliases) FROM drive_label WHERE space_id=$1 ORDER BY name").bind(a.space).fetch_all(&mut *a.tx).await?;
    Ok(Json(json!({"accounts":accounts,"labels":labels,"projects":projects(&mut a,false).await?,"configured":configured(),"hasTeam":true,"origins":[]})))
}
async fn roots(State(app):State<App>,h:HeaderMap)->Result<Json<Vec<Value>>>{
    let mut a=actor(&app,&h,false).await?;
    Ok(Json(sqlx::query_scalar("SELECT jsonb_build_object('id',a.artcl_idntfr,'storageId',s.storage_id,'name',s.display_name,'folderName',a.artcl_nm,
     'provider',coalesce(s.provider,CASE WHEN s.storage_id=1 THEN 'oci' END),'writesPaused',s.writes_paused)
     || CASE WHEN m.root_acl_enabled THEN jsonb_build_object('permissions',jsonb_build_object('read',drive_root_allowed($2,$1,a.storage_id,'read'),
      'create',drive_root_allowed($2,$1,a.storage_id,'create'),'update',drive_root_allowed($2,$1,a.storage_id,'update'),'delete',drive_root_allowed($2,$1,a.storage_id,'delete'))) ELSE '{}'::jsonb END
     FROM doc_artcl a JOIN object_storage s USING(storage_id) JOIN doc_space_acs_authrt m ON m.acnt_idntfr=$2 AND m.doc_space_idntfr=$1
     WHERE a.doc_space_idntfr=$1 AND s.owner_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL ORDER BY a.storage_id")
     .bind(a.space).bind(a.uid).fetch_all(&mut *a.tx).await?))
}

async fn policy(State(app):State<App>,h:HeaderMap)->Result<Json<Value>>{
    let mut a=actor(&app,&h,false).await?;
    Ok(Json(sqlx::query_scalar("SELECT jsonb_build_object('limitMiB',file_upld_lmt_mib,'maxMiB',64) FROM doc_space WHERE doc_space_idntfr=$1").bind(a.space).fetch_one(&mut *a.tx).await?))
}
