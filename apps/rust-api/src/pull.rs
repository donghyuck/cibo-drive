// Snapshot-only DAV planning. Reject incomplete pages before computing changes.
use super::*;
use std::collections::{HashMap,HashSet};
use serde::Serialize;

#[derive(Deserialize,Serialize)]
struct Remote {
    path:String,folder:bool,#[serde(alias="version")]etag:String,size:u64
}
#[derive(Deserialize,Serialize)]
#[serde(rename_all="camelCase")]
struct Local {
    id:Uuid,path:String,folder:bool,revision:i32,hash:Option<String>,nested:bool,child_count:i32,has_children:bool
}
#[derive(Deserialize,Clone)]
struct Base {path:String,id:Uuid,etag:String,hash:Option<String>,folder:bool}
#[derive(Deserialize,Default)]
#[serde(default,rename_all="camelCase")]
struct Options {
    include_hidden:bool,include_subfolders:Option<bool>,selection:Option<Vec<String>>,full:bool,overwrite_id:Option<Uuid>,delete_confirmed:bool
}
fn parent(path:&str)->&str{path.rsplit_once('/').map_or("",|v|v.0)}
fn visible(path:&str,folder:bool,hidden:bool,recursive:bool)->bool{
    (hidden||!path.split('/').any(|p|p.starts_with('.')))&&(recursive||(!folder&&!path.contains('/')))
}
fn too_large()->Error{Error(Code::PAYLOAD_TOO_LARGE)}
fn conflict()->Error{Error(Code::CONFLICT)}
fn order(a:&str,b:&str)->std::cmp::Ordering{a.encode_utf16().cmp(b.encode_utf16())}
async fn scan(app:&Server,login:&Login,root:&str,hidden:bool,recursive:bool)->Result<Vec<Remote>>{
    let mut queue=vec![String::new()];
    let mut files=Vec::new();
    while let Some(prefix)=queue.pop(){
        let dir=[root,&prefix].into_iter().filter(|p|!p.is_empty()).collect::<Vec<_>>().join("/");
        let mut raw=read_page(app,login,Some(&dir),20,true,true).await?;
        let rows:Vec<Remote>=serde_json::from_value(raw["items"].take()).map_err(|_|upstream())?;
        for mut r in rows{
            if !root.is_empty(){r.path=r.path.strip_prefix(&format!("{root}/")).ok_or_else(upstream)?.to_owned()}
            if !visible(&r.path,r.folder,hidden,recursive){continue}
            if files.len()>=1000||r.path.split('/').count()>24{return Err(too_large())}
            if r.folder{queue.push(r.path.clone())}
            files.push(r)
        }
    }
    files.sort_by(|a,b|order(&a.path,&b.path));
    Ok(files)
}
async fn local(a:&mut Actor,folder:Uuid,hidden:bool,recursive:bool)->Result<Vec<Local>>{
    let mut rows:Vec<Value>=sqlx::query_scalar(r#"WITH RECURSIVE visible AS (
      SELECT a.artcl_idntfr AS id,a.up_artcl_idntfr AS parent,a.artcl_nm AS name,a.s3_objt_key IS NULL AS folder,a.cn_ver_no AS revision,a.file_sha256 AS hash,
      EXISTS(SELECT 1 FROM svn_folder_policy p WHERE p.folder_id=a.artcl_idntfr) AS nested
      FROM doc_artcl a JOIN object_storage s USING(storage_id)
      WHERE a.doc_space_idntfr=$2 AND s.owner_space_idntfr=$2 AND a.del_grp_idntfr IS NULL AND ($3 OR left(a.artcl_nm,1)<>'.')
      ), items AS (
        SELECT v.*,name::text AS path FROM visible v WHERE parent=$1
        UNION ALL SELECT v.*,i.path||'/'||v.name FROM visible v JOIN items i ON v.parent=i.id WHERE $4 AND i.folder AND NOT i.nested
      ) SELECT jsonb_build_object('id',i.id,'path',i.path,'folder',i.folder,'hash',i.hash,'revision',i.revision,'nested',i.nested,'childCount',n,'hasChildren',n>0)
      FROM items i CROSS JOIN LATERAL (SELECT count(*) AS n FROM doc_artcl child WHERE child.up_artcl_idntfr=i.id AND child.del_grp_idntfr IS NULL) c LIMIT 2001"#)
        .bind(folder).bind(a.space).bind(hidden).bind(recursive).fetch_all(&mut *a.tx).await?;
    if rows.len()>2000{return Err(too_large())}
    let mut files:Vec<Local>=rows.drain(..).map(|v|serde_json::from_value(v).map_err(|_|upstream())).collect::<Result<_>>()?;
    files.sort_by(|a,b|order(&a.path,&b.path));
    Ok(files)
}
const COLLISION:&str="팀 폴더 변경 또는 이름 충돌";
const DEFER:&str="하위 항목 처리 후 다시 확인";
fn plan(remote:&[Remote],local:&[Local],base:&[Base],rights:[bool;3])->Vec<Value>{
    let src:HashMap<_,_>=remote.iter().map(|x|(x.path.as_str(),x)).collect();
    let dst:HashMap<_,_>=local.iter().map(|x|(x.path.as_str(),x)).collect();
    let old:HashMap<_,_>=base.iter().map(|x|(x.path.as_str(),x)).collect();
    let mut paths=src.keys().chain(old.keys()).copied().collect::<Vec<_>>();
    paths.sort_by(|a,b|order(a,b));paths.dedup();
    let mut blocked=HashSet::new();
    let mut changes=Vec::new();
    for path in paths {
        let (r,l,b)=(src.get(path),dst.get(path),old.get(path));
        if r.is_none()&&l.is_none(){continue}
        let (action,allowed)=if r.is_none(){("delete",rights[2])}else if b.is_some(){("update",rights[1])}else{("create",rights[0])};
        let matches=l.zip(b).is_some_and(|(l,b)|l.id==b.id&&l.folder==b.folder&&l.hash==b.hash);
        let nested=l.is_some_and(|l|l.nested);
        if matches&&!nested&&r.zip(b).is_some_and(|(r,b)|r.etag==b.etag&&r.folder==b.folder){continue}
        let size=r.map_or(0,|x|x.size);
        let folder=r.map_or_else(||l.unwrap().folder,|x|x.folder);
        let mut reason=if nested||blocked.contains(parent(path)){Some("상위 폴더 제외 또는 별도 연결")}
            else if b.is_none()&&l.is_some()||b.is_some()&&!matches||l.is_some_and(|l|l.folder!=folder){Some(COLLISION)}
            else if !allowed{Some("동기화 권한 꺼짐")}
            else if !folder&&size>16*1024*1024{Some("단일 파일 크기 한도 초과")}
            else{None};
        if reason.is_some()&&(folder||l.is_some_and(|l|l.folder)){blocked.insert(path);}
        if reason.is_none()&&action=="delete"&&folder&&l.is_some_and(|x|x.has_children){reason=Some(DEFER)}
        let key=hash(&json!([path,action,folder,size,r.map(|x|&x.etag),l.map(|x|x.id),l.map(|x|&x.hash),l.map(|x|x.revision)]).to_string());
        changes.push(json!({"path":path,"action":action,"folder":folder,"size":size,"reason":reason,"choice":&key[..24]}));
    }
    let mut removable=HashSet::new();
    for c in changes.iter_mut().rev(){
        if c["action"]!="delete"{continue}
        let path=c["path"].as_str().unwrap().to_owned();
        if c["reason"]==DEFER{
            let kids=local.iter().filter(|x|parent(&x.path)==path).collect::<Vec<_>>();
            if !kids.is_empty()&&kids.len()==dst[path.as_str()].child_count as usize&&kids.iter().all(|x|removable.contains(&x.path)){c["afterChildren"]=json!(true)}
        }
        if c["reason"].is_null()||c["afterChildren"]==true{removable.insert(path);}
    }
    changes
}

fn overwrite(changes:&[Value],remote:&[Remote],local:&[Local],base:&[Base],id:Uuid,connection:Uuid,dir:&str)->Result<Value>{
    let l=local.iter().find(|x|x.id==id&&!x.folder&&!x.nested&&visible(&x.path,false,false,true)).ok_or_else(conflict)?;
    let r=remote.iter().find(|x|x.path==l.path&&!x.folder&&x.size<=16*1024*1024&&!x.etag.is_empty()).ok_or_else(conflict)?;
    if base.iter().any(|x|x.path==r.path&&(x.id!=id||x.folder||x.etag==r.etag)||x.id==id&&x.path!=r.path){return Err(conflict())}
    let mut c=changes.iter().find(|c|c["path"]==l.path&&(c["reason"].is_null()||c["reason"]==COLLISION)).ok_or_else(conflict)?.clone();
    let clash=!c["reason"].is_null();
    c["choice"]=json!(&hash(&json!(["overwrite",connection,dir,c["choice"],clash]).to_string())[..24]);
    c["action"]=json!("update");
    c["reason"]=Value::Null;
    c["id"]=json!(id);
    c["conflict"]=json!(clash);
    Ok(c)
}

// PostgreSQL returns jsonb object keys in length/byte order. Preserve that
// order and the field order used by the web client for the preview digest.
fn baseline_json(v:&Value)->String{
    match v{
        Value::Array(a)=>format!("[{}]",a.iter().map(baseline_json).collect::<Vec<_>>().join(",")),
        Value::Object(o)=>{
            let mut keys=o.keys().collect::<Vec<_>>();
            keys.sort_by(|a,b|a.len().cmp(&b.len()).then(a.cmp(b)));
            format!("{{{}}}",keys.into_iter().map(|k|format!("{}:{}",json!(k),baseline_json(&o[k]))).collect::<Vec<_>>().join(","))
        }
        _=>v.to_string(),
    }
}
pub(super) async fn preview(State(app):State<App>,h:HeaderMap,Path(folder):Path<Uuid>,Json(v):Json<Value>)->Result<Response>{
    static SLOTS:Semaphore=Semaphore::const_new(2);
    let mut a=actor(&app,&h,false).await?;
    let o:Options=serde_json::from_value(v).map_err(|_|bad())?;
    let hidden=o.include_hidden;
    let recursive=o.include_subfolders.unwrap_or(true);
    if o.full||o.overwrite_id.is_some()&&(hidden||o.delete_confirmed)||o.selection.as_ref().is_some_and(|s|s.is_empty()||s.len()>2000||s.iter().any(|v|v.len()!=24||!v.bytes().all(|c|c.is_ascii_hexdigit()&&!c.is_ascii_uppercase()))){return Err(bad())}
    let _slot=SLOTS.try_acquire().map_err(|_|Error(Code::TOO_MANY_REQUESTS))?;
    sqlx::query(concat!(include_str!("tree.sql"),"SELECT 1 FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL")).bind(a.space).bind(a.uid).bind(false).bind(folder).fetch_one(&mut *a.tx).await?;
    let policy="SELECT p.connection_id,p.directory,p.allow_create,p.allow_update,p.allow_delete,p.sync_baseline
        FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
        JOIN doc_space_acs_authrt m ON m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=c.account_id
        JOIN user_acnt u ON u.acnt_idntfr=m.acnt_idntfr
        JOIN lgn_ssn s ON s.acnt_idntfr=c.account_id AND s.ssn_tkn_sha256=$4 AND s.expry_dt>clock_timestamp() AND s.active_space_idntfr=p.space_id
        WHERE p.folder_id=$1 AND p.space_id=$2 AND c.account_id=$3 AND u.acnt_stts_cd='active' AND m.team_role_cd IN ('editor','admin')";
    type Link=(Uuid,String,bool,bool,bool,Value);
    let link:Link=sqlx::query_as(policy).bind(folder).bind(a.space).bind(a.uid).bind(&a.digest).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let (id,dir,create,update,delete,baseline)=&link;
    let mut owner=management::Account{uid:a.uid,space:Some(a.space),tx:a.tx};
    let login=credentials(&mut owner,*id).await?;
    a.tx=owner.tx;
    let remote=timeout(Duration::from_secs(90),scan(&app,&login,dir,hidden,recursive)).await.map_err(|_|upstream())??;
    let files=local(&mut a,folder,hidden,recursive).await?;
    let current:Link=sqlx::query_as(policy).bind(folder).bind(a.space).bind(a.uid).bind(&a.digest).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    if current!=link{return Err(conflict())}
    let base:Vec<Base>=serde_json::from_value(baseline.clone()).map_err(|_|upstream())?;
    let mut fields=vec![json!(folder),json!(hidden),json!(recursive),json!(id),json!(dir),json!(create),json!(update),json!(delete)].into_iter().map(|v|v.to_string()).collect::<Vec<_>>();
    fields.push(baseline_json(baseline));
    if let Some(id)=o.overwrite_id{fields.push(json!(id).to_string())}
    fields.push(serde_json::to_string(&remote).map_err(|_|upstream())?);
    fields.push(serde_json::to_string(&files).map_err(|_|upstream())?);
    let token=hash(&format!("[{}]",fields.join(",")));
    let all=&base;
    let selected=all.iter().filter(|x|visible(&x.path,x.folder,hidden,recursive)).cloned().collect::<Vec<_>>();
    let mut changes=plan(&remote,&files,&selected,[*create,*update,*delete]);
    if let Some(file)=o.overwrite_id{
        if !*update{return Err(conflict())}
        changes=vec![overwrite(&changes,&remote,&files,&base,file,*id,dir)?];
    }
    let mut batch=Vec::new();
    let mut n=0;
    for c in &changes{
        if !c["reason"].is_null()||o.selection.as_ref().is_some_and(|s|!s.iter().any(|v|c["choice"]==*v)){continue}
        n+=c["size"].as_u64().unwrap();
        if n>48*1024*1024||batch.len()==50{break}
        batch.push(&c["path"]);
    }
    let items=remote.iter().filter(|r|o.overwrite_id.is_none()||changes[0]["path"]==r.path).map(|r|json!({"path":r.path,"folder":r.folder,"size":r.size})).collect::<Vec<_>>();
    Ok(Json(json!({"token":token,"changes":changes,"items":items,"batch":batch})).into_response())
}

#[test]
fn protects_local_changes_and_nested_folders(){
    let file=Local{id:Uuid::new_v4(),path:"work".into(),folder:true,nested:true,revision:1,hash:None,child_count:0,has_children:false};
    let row=|p:&str,folder:bool| Remote{path:p.into(),folder,etag:String::new(),size:0};
    let changes=plan(&[row("work",true),row("work/file",false),row("ok",false)],&[file],&[],[true;3]);
    assert!(changes[0]["reason"].is_null());
    assert_eq!(changes[1]["reason"],"상위 폴더 제외 또는 별도 연결");
    assert_eq!(changes[1]["reason"],changes[2]["reason"]);
}
