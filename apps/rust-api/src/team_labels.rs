use super::*;
use axum::{http::Method, routing::put};
use cloud_auth::{bad, denied};
use std::collections::{HashMap, HashSet};
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
async fn role(a: &mut Actor, write: bool) -> Result<String> {
    if write {
        sqlx::query("SELECT doc_space_idntfr FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
            .bind(a.space)
            .fetch_one(&mut *a.tx)
            .await?;
    }
    let r:String=sqlx::query_scalar("SELECT m.team_role_cd::text FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'").bind(a.uid).bind(a.space).fetch_one(&mut *a.tx).await?;
    if write && r == "viewer" {
        return Err(denied());
    }
    Ok(r)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    provider: String,
    item: Uuid,
}
async fn trail(a: &mut Actor, target: &Target) -> Result<Vec<Uuid>> {
    if target.provider != "team" {
        return Err(bad());
    }
    Ok(sqlx::query_scalar("WITH RECURSIVE chain AS (
 SELECT artcl_idntfr,up_artcl_idntfr parent,ARRAY[artcl_idntfr] ids FROM doc_artcl
 WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 AND del_grp_idntfr IS NULL AND drive_root_allowed($3,$1,storage_id,'read')
 UNION ALL SELECT d.artcl_idntfr,d.up_artcl_idntfr,d.artcl_idntfr||c.ids FROM chain c JOIN doc_artcl d ON d.artcl_idntfr=c.parent
 WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NULL AND d.s3_objt_key IS NULL AND NOT d.artcl_idntfr=ANY(c.ids)
 AND drive_root_allowed($3,$1,d.storage_id,'read')) SELECT ids FROM chain WHERE parent IS NULL")
 .bind(a.space).bind(target.item).bind(a.uid).fetch_one(&mut *a.tx).await?)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    id: Uuid,
    revision: i32,
    assigned: bool,
}
async fn read(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
) -> Result<Json<Value>> {
    context(app, h, t, None).await
}
async fn assign(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
    Json(c): Json<Change>,
) -> Result<Json<Value>> {
    context(app, h, t, Some(c)).await
}
async fn context(app: App, h: HeaderMap, t: Target, body: Option<Change>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let r = role(&mut a, body.is_some()).await?;
    let ids = trail(&mut a, &t).await?;
    if let Some(c) = body {
        if c.revision <= 0 {
            return Err(bad());
        }
        if sqlx::query("SELECT id FROM drive_label WHERE space_id=$1 AND id=$2 AND revision=$3")
            .bind(a.space)
            .bind(c.id)
            .bind(c.revision)
            .fetch_optional(&mut *a.tx)
            .await?
            .is_none()
        {
            return Err(conflict());
        }
        sqlx::query(if c.assigned{"INSERT INTO team_item_label(item_id,label_id,space_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING"}else{"DELETE FROM team_item_label WHERE item_id=$1 AND label_id=$2 AND space_id=$3"}).bind(t.item).bind(c.id).bind(a.space).execute(&mut *a.tx).await?;
    }
    let svn:Option<(Uuid,String)>=sqlx::query_as("SELECT folder_id,directory FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2) ORDER BY array_position($2,folder_id) DESC LIMIT 1").bind(a.space).bind(&ids).fetch_optional(&mut *a.tx).await?;
    let labels:Vec<Value>=sqlx::query_scalar(r#"SELECT jsonb_build_object('id',id,'name',name,'color',color,'description',description,'inherit',inherit,'aliases',aliases,'revision',revision,
 'editable',$3='admin' OR ($3='editor' AND coalesce(creator=$2,false)),
 'direct',coalesce($5=ANY(src),false),
 'inherited',inherit AND coalesce(src && $4[1:cardinality($4)-1],false),
 'svn',coalesce($6=ANY(src) OR (inherit AND src && $4[1:array_position($4,$6)]),false))
 FROM drive_label l CROSS JOIN LATERAL (SELECT array_agg(item_id) src FROM team_item_label WHERE space_id=$1 AND label_id=l.id AND item_id=ANY($4::uuid[])) links
 WHERE space_id=$1 ORDER BY lower(name),id"#).bind(a.space).bind(a.uid).bind(&r).bind(&ids).bind(t.item).bind(svn.as_ref().map(|s|s.0)).fetch_all(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Json(
        json!({"canAssign":r!="viewer","canCreate":r!="viewer","svn":svn.map(|(id,d)|json!({"folderId":id,"directory":d})),"labels":labels}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Label {
    name: String,
    aliases: Vec<String>,
    description: String,
    color: String,
    inherit: bool,
}
fn valid(s: &str, n: usize) -> bool {
    !s.chars().any(char::is_control) && s.encode_utf16().count() <= n
}
async fn definition(
    State(app): State<App>,
    h: HeaderMap,
    method: Method,
    Path(params): Path<HashMap<String, Uuid>>,
    Json(v): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let r = role(&mut a, true).await?;
    let old = params.get("id");
    if let Some(id) = old {
        let rev = v["revision"].as_i64().filter(|x| *x > 0).ok_or_else(bad)?;
        let (owner, current): (Option<Uuid>, i32) = sqlx::query_as(
            "SELECT creator,revision FROM drive_label WHERE space_id=$1 AND id=$2 FOR UPDATE",
        )
        .bind(a.space)
        .bind(id)
        .fetch_one(&mut *a.tx)
        .await?;
        if r != "admin" && owner != Some(a.uid) {
            return Err(denied());
        }
        if rev != current as i64 {
            return Err(conflict());
        }
        if method == Method::DELETE {
            sqlx::query("DELETE FROM drive_label WHERE space_id=$1 AND id=$2")
                .bind(a.space)
                .bind(id)
                .execute(&mut *a.tx)
                .await?;
            a.tx.commit().await?;
            return Ok(Json(json!({"id":id})));
        }
    }
    let l: Label = serde_json::from_value(v["label"].clone()).map_err(|_| bad())?;
    let name = l.name.trim();
    let desc = l.description.trim();
    let aliases: Vec<_> = l.aliases.iter().map(|s| s.trim().to_owned()).collect();
    if !matches!(
        l.color.as_str(),
        "teal" | "blue" | "violet" | "amber" | "rose" | "green"
    ) || name.is_empty()
        || !valid(name, 48)
        || !valid(desc, 240)
        || aliases.len() > 16
        || aliases.iter().any(|s| s.is_empty() || !valid(s, 48))
    {
        return Err(bad());
    }
    let names="ARRAY(SELECT normalize(x,NFC) FROM unnest($6::text[]) WITH ORDINALITY t(x,i) WHERE normalize(x,NFC)<>normalize($2::text,NFC) GROUP BY normalize(x,NFC) ORDER BY min(i))";
    let query = if old.is_some() {
        format!("UPDATE drive_label SET name=normalize($2::text,NFC),color=$3,description=normalize($4::text,NFC),inherit=$5,aliases={names},revision=revision+1 WHERE space_id=$1 AND id=$7 RETURNING id,revision")
    } else {
        format!("INSERT INTO drive_label(space_id,name,color,description,inherit,aliases,creator) VALUES($1,normalize($2::text,NFC),$3,normalize($4::text,NFC),$5,{names},$7) RETURNING id,revision")
    };
    let (id, revision): (Uuid, i32) = sqlx::query_as(&query)
        .bind(a.space)
        .bind(name)
        .bind(&l.color)
        .bind(desc)
        .bind(l.inherit)
        .bind(aliases)
        .bind(old.copied().unwrap_or(a.uid))
        .fetch_one(&mut *a.tx)
        .await?;
    a.tx.commit().await?;
    Ok(Json(json!({"id":id,"revision":revision})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    id: Uuid,
    revision: i32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    items: Vec<Uuid>,
    labels: Vec<Revision>,
}
async fn batch(
    State(app): State<App>,
    h: HeaderMap,
    Query(t): Query<Target>,
    Json(b): Json<Batch>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let ids: Vec<_> = b.labels.iter().map(|l| l.id).collect();
    if !(2..=100).contains(&b.items.len())
        || !(1..=20).contains(&ids.len())
        || b.items.iter().collect::<HashSet<_>>().len() != b.items.len()
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        || b.labels.iter().any(|l| l.revision <= 0)
    {
        return Err(bad());
    }
    role(&mut a, true).await?;
    trail(&mut a, &t).await?;
    let rows=sqlx::query("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_idntfr=ANY($3) AND del_grp_idntfr IS NULL AND drive_root_allowed($4,$1,storage_id,'read') FOR SHARE").bind(a.space).bind(t.item).bind(&b.items).bind(a.uid).fetch_all(&mut *a.tx).await?;
    if rows.len() != b.items.len() {
        return Err(Error(Code::NOT_FOUND));
    }
    let live: Vec<(Uuid, i32)> =
        sqlx::query_as("SELECT id,revision FROM drive_label WHERE space_id=$1 AND id=ANY($2)")
            .bind(a.space)
            .bind(&ids)
            .fetch_all(&mut *a.tx)
            .await?;
    if b.labels.iter().any(|l| !live.contains(&(l.id, l.revision))) {
        return Err(conflict());
    }
    let added=sqlx::query("INSERT INTO team_item_label(item_id,label_id,space_id) SELECT i,l,$3 FROM unnest($1::uuid[]) i CROSS JOIN unnest($2::uuid[]) l ON CONFLICT DO NOTHING").bind(&b.items).bind(&ids).bind(a.space).execute(&mut *a.tx).await?.rows_affected();
    a.tx.commit().await?;
    Ok(Json(json!({"items":b.items.len(),"added":added})))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/labels", get(read).post(definition))
        .route("/api/labels/{id}", put(definition).delete(definition))
        .route("/api/labels/assignment", put(assign))
        .route("/api/labels/batch", post(batch))
}
