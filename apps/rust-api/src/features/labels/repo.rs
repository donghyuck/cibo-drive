use crate::platform::statements::Params;
use crate::*;

pub(super) async fn team_items(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',f.artcl_idntfr,'path',f.path,'folder',f.s3_objt_key IS NULL) FROM tree f JOIN team_item_label tl ON tl.item_id=f.artcl_idntfr WHERE tl.space_id=$1 AND tl.label_id=$4 LIMIT 51"),params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn linked_items(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('bindingId',b.id,'folder',b.mcp_review_label,'directory',b.directory) FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id JOIN personal_item_label l ON l.drive_id=d.id AND l.item_id=b.folder_id WHERE d.account_id=$1 AND l.label_id=$2 AND b.mcp_review_label IS NOT NULL",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn resolve_label(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with("SELECT jsonb_build_object('id',id,'name',name,'aliases',aliases,'description',description,'inherit',inherit) FROM drive_label WHERE space_id=$1 AND (lower(name)=lower(normalize($2::text,NFC)) OR EXISTS(SELECT FROM unnest(aliases) a WHERE lower(a)=lower(normalize($2::text,NFC))))",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn revisions(
    db: &mut sqlx::PgConnection,
    params: Params<5>,
) -> sqlx::Result<Vec<(Uuid, i64, bool)>> {
    sqlx::query_as_with(concat!(include_str!("../../platform/sql/tree.sql"),"
      SELECT f.artcl_idntfr,f.cn_ver_no::bigint,EXISTS(
        SELECT FROM team_item_label t WHERE t.space_id=$1 AND t.label_id=l.id
          AND (t.item_id=f.artcl_idntfr OR (l.inherit AND t.item_id=ANY(f.ids)))
      ) FROM tree f JOIN drive_label l ON l.id=$4 AND l.space_id=$1
      WHERE f.s3_objt_key IS NOT NULL AND CASE WHEN $5::uuid[] IS NOT NULL THEN f.artcl_idntfr=ANY($5)
        ELSE EXISTS(SELECT FROM unnest(array_prepend(l.name,l.aliases)) n
          WHERE btrim(n)<>'' AND strpos(lower(normalize(array_to_string(f.path,'/'))),lower(normalize(n)))>0) END
      ORDER BY f.artcl_idntfr LIMIT 51"),params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn bindings(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
    label: Uuid,
    digest: &str,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar("SELECT jsonb_build_object('id',b.id,'drive',d.id,'root',b.root_id,'label',b.mcp_review_label,'folder',b.folder_id,'wbs',b.mcp_wbs_file,'directory',b.directory,'history',b.mcp_history,'state',jsonb_build_object('ignore',coalesce(b.sync_state->'ignore','[]'::jsonb)),'svn',s.id,'revision',b.xmin::text,'identity',d.provider_identity_hash,'peer',s.xmin::text)
      FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id
      JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
      JOIN personal_item_label l ON l.drive_id=d.id AND l.item_id=b.folder_id
      JOIN drive_label x ON x.id=l.label_id AND x.space_id=$2
      JOIN mcp_acs_tkn t ON t.acnt_idntfr=d.account_id AND t.doc_space_idntfr=x.space_id
      JOIN doc_space_acs_authrt m ON m.acnt_idntfr=d.account_id AND m.doc_space_idntfr=x.space_id
      WHERE d.account_id=$1 AND x.id=$3 AND t.tkn_sha256=$4 AND t.expry_dt>clock_timestamp() AND t.pkce_challenge IS NULL
        AND (t.service_scopes IS NULL OR t.service_scopes @> ARRAY['storage:read','repository:read'])
        AND d.provider='google' AND b.mcp_review_label IS NOT NULL
        AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id))) ORDER BY b.id")
        .bind(uid)
        .bind(space)
        .bind(label)
        .bind(digest)
        .fetch_all(db)
        .await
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

pub(super) async fn role(
    db: &mut sqlx::PgConnection,
    uid: Uuid,
    space: i32,
) -> sqlx::Result<String> {
    sqlx::query_scalar("SELECT m.team_role_cd::text FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'")
        .bind(uid)
        .bind(space)
        .fetch_one(db)
        .await
}

pub(super) async fn ancestors(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<Vec<Uuid>> {
    sqlx::query_scalar_with("WITH RECURSIVE chain AS (
 SELECT artcl_idntfr,up_artcl_idntfr parent,ARRAY[artcl_idntfr] ids FROM doc_artcl
 WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 AND del_grp_idntfr IS NULL AND drive_root_allowed($3,$1,storage_id,'read')
 UNION ALL SELECT d.artcl_idntfr,d.up_artcl_idntfr,d.artcl_idntfr||c.ids FROM chain c JOIN doc_artcl d ON d.artcl_idntfr=c.parent
 WHERE d.doc_space_idntfr=$1 AND d.del_grp_idntfr IS NULL AND d.s3_objt_key IS NULL AND NOT d.artcl_idntfr=ANY(c.ids)
 AND drive_root_allowed($3,$1,d.storage_id,'read')) SELECT ids FROM chain WHERE parent IS NULL",params.0)
        .fetch_one(db)
        .await
}

pub(super) async fn lock_label(
    db: &mut sqlx::PgConnection,
    space: i32,
    label: Uuid,
    revision: i32,
) -> sqlx::Result<Option<sqlx::postgres::PgRow>> {
    sqlx::query("SELECT id FROM drive_label WHERE space_id=$1 AND id=$2 AND revision=$3")
        .bind(space)
        .bind(label)
        .bind(revision)
        .fetch_optional(db)
        .await
}

pub(super) async fn assign_item(
    db: &mut sqlx::PgConnection,
    assigned: bool,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with(if assigned {
        "INSERT INTO team_item_label(item_id,label_id,space_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM team_item_label WHERE item_id=$1 AND label_id=$2 AND space_id=$3"
    },params.0)
        .execute(db)
        .await
}

pub(super) async fn svn_policy(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Option<(Uuid, String)>> {
    sqlx::query_as_with("SELECT folder_id,directory FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2) ORDER BY array_position($2,folder_id) DESC LIMIT 1",params.0)
        .fetch_optional(db)
        .await
}

pub(super) async fn context(
    db: &mut sqlx::PgConnection,
    params: Params<6>,
) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar_with(
        r#"SELECT jsonb_build_object('id',id,'name',name,'color',color,'description',description,'inherit',inherit,'aliases',aliases,'revision',revision,
 'editable',$3='admin' OR ($3='editor' AND coalesce(creator=$2,false)),
 'direct',coalesce($5=ANY(src),false),
 'inherited',inherit AND coalesce(src && $4[1:cardinality($4)-1],false),
 'svn',coalesce($6=ANY(src) OR (inherit AND src && $4[1:array_position($4,$6)]),false))
 FROM drive_label l CROSS JOIN LATERAL (SELECT array_agg(item_id) src FROM team_item_label WHERE space_id=$1 AND label_id=l.id AND item_id=ANY($4::uuid[])) links
 WHERE space_id=$1 ORDER BY lower(name),id"#,params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn definition(
    db: &mut sqlx::PgConnection,
    space: i32,
    id: Uuid,
) -> sqlx::Result<(Option<Uuid>, i32)> {
    sqlx::query_as(
        "SELECT creator,revision FROM drive_label WHERE space_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(space)
    .bind(id)
    .fetch_one(db)
    .await
}

pub(super) async fn delete_label(
    db: &mut sqlx::PgConnection,
    space: i32,
    id: Uuid,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query("DELETE FROM drive_label WHERE space_id=$1 AND id=$2")
        .bind(space)
        .bind(id)
        .execute(db)
        .await
}

pub(super) async fn lock_item(
    db: &mut sqlx::PgConnection,
    params: Params<4>,
) -> sqlx::Result<Vec<sqlx::postgres::PgRow>> {
    sqlx::query_with("SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_idntfr=ANY($3) AND del_grp_idntfr IS NULL AND drive_root_allowed($4,$1,storage_id,'read') FOR SHARE",params.0)
        .fetch_all(db)
        .await
}

pub(super) async fn lock_labels(
    db: &mut sqlx::PgConnection,
    params: Params<2>,
) -> sqlx::Result<Vec<(Uuid, i32)>> {
    sqlx::query_as_with(
        "SELECT id,revision FROM drive_label WHERE space_id=$1 AND id=ANY($2)",
        params.0,
    )
    .fetch_all(db)
    .await
}

pub(super) async fn add_label(
    db: &mut sqlx::PgConnection,
    params: Params<3>,
) -> sqlx::Result<sqlx::postgres::PgQueryResult> {
    sqlx::query_with("INSERT INTO team_item_label(item_id,label_id,space_id) SELECT i,l,$3 FROM unnest($1::uuid[]) i CROSS JOIN unnest($2::uuid[]) l ON CONFLICT DO NOTHING",params.0)
        .execute(db)
        .await
}

fn save_label_sql(existing: bool) -> String {
    let names="ARRAY(SELECT normalize(x,NFC) FROM unnest($6::text[]) WITH ORDINALITY t(x,i) WHERE normalize(x,NFC)<>normalize($2::text,NFC) GROUP BY normalize(x,NFC) ORDER BY min(i))";
    if existing {
        format!("UPDATE drive_label SET name=normalize($2::text,NFC),color=$3,description=normalize($4::text,NFC),inherit=$5,aliases={names},revision=revision+1 WHERE space_id=$1 AND id=$7 RETURNING id,revision")
    } else {
        format!("INSERT INTO drive_label(space_id,name,color,description,inherit,aliases,creator) VALUES($1,normalize($2::text,NFC),$3,normalize($4::text,NFC),$5,{names},$7) RETURNING id,revision")
    }
}

pub(super) struct LabelWrite<'a> {
    pub(super) name: &'a str,
    pub(super) color: &'a str,
    pub(super) description: &'a str,
    pub(super) inherit: bool,
    pub(super) aliases: Vec<String>,
}
pub(super) async fn save_label(
    a: &mut Actor,
    old: Option<&Uuid>,
    l: LabelWrite<'_>,
) -> Result<(Uuid, i32)> {
    let query = save_label_sql(old.is_some());
    let (id, revision): (Uuid, i32) = sqlx::query_as(&query)
        .bind(a.space)
        .bind(l.name)
        .bind(l.color)
        .bind(l.description)
        .bind(l.inherit)
        .bind(l.aliases)
        .bind(old.copied().unwrap_or(a.uid))
        .fetch_one(&mut *a.tx)
        .await?;
    Ok((id, revision))
}
