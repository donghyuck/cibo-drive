use crate::*;
use cloud_auth::{bad, denied};
fn text(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| {
            !s.trim().is_empty()
                && s.encode_utf16().count() <= 80
                && !s.chars().any(char::is_control)
        })
        .map(str::trim)
        .ok_or_else(bad)
}
async fn save(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    sqlx::query("SELECT 1 FROM doc_space_acs_authrt WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2 AND team_role_cd='admin' FOR SHARE").bind(a.space).bind(a.uid).fetch_optional(&mut *a.tx).await?.ok_or_else(denied)?;
    let kind = match v.get("documentType").ok_or_else(bad)? {
        Value::Null => None,
        Value::String(s)
            if !s.is_empty()
                && s.len() <= 64
                && s.as_bytes()[0].is_ascii_lowercase()
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') =>
        {
            Some(s.as_str())
        }
        _ => return Err(bad()),
    };
    let project = match v.get("project").ok_or_else(bad)? {
        Value::Null => None,
        s => Some(text(s)?),
    };
    let permitted:bool=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT drive_root_allowed($2,$1,storage_id,'update') FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NOT NULL")).bind(a.space).bind(a.uid).bind(false).bind(id).fetch_one(&mut *a.tx).await?;
    if !permitted {
        return Err(denied());
    }
    if sqlx::query("UPDATE doc_artcl SET manual_doc_type=$3,project_nm=normalize($4::text,NFC) WHERE doc_space_idntfr=$1 AND artcl_idntfr=$2 AND del_grp_idntfr IS NULL AND ($3::text IS NULL OR manual_doc_type=$3 OR EXISTS(SELECT 1 FROM doc_type_def WHERE doc_type_cd=$3 AND use_yn))").bind(a.space).bind(id).bind(kind).bind(project).execute(&mut *a.tx).await?.rows_affected()!=1{return Err(bad())}
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
async fn read(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut row:Value=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"SELECT jsonb_build_object('name',f.artcl_nm,'revision',f.cn_ver_no,'type',coalesce(f.manual_doc_type,CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json->>'type' END,CASE WHEN lower(f.artcl_nm) LIKE '%.epub' THEN 'book' END,'unclassified'),'manualType',f.manual_doc_type,'project',d.project_nm,'catalog',CASE WHEN t.catalog_rev_no=f.cn_ver_no THEN t.catalog_json END,'queued',coalesce(t.catalog_req_yn,false),'catalogError',t.catalog_fail_rsn,'canReprocess',coalesce(t.prcs_stts_cd='ready' AND jsonb_array_length(t.src_sctn_list)>0,false)) FROM tree f JOIN doc_artcl d USING(artcl_idntfr) LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE f.artcl_idntfr=$4 AND f.s3_objt_key IS NOT NULL")).bind(a.space).bind(a.uid).bind(false).bind(id).fetch_one(&mut *a.tx).await?;
    let catalog = row
        .as_object_mut()
        .unwrap()
        .remove("catalog")
        .unwrap_or_default();
    let reader = matches!(
        row["name"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase()
            .rsplit('.')
            .next(),
        Some("md" | "pdf" | "epub")
    );
    let rev = row["revision"].as_i64().unwrap_or(0);
    let cite = |f: &mut Value| {
        let segment = f["segment"].as_i64().unwrap_or(0);
        let offset = f["offset"].as_i64().unwrap_or(0);
        let length = f["text"].as_str().unwrap_or("").chars().count();
        let mut link = format!(
            "{}/?file={id}&segment={segment}&offset={offset}&length={length}",
            cloud_auth::origin()
        );
        if reader || rev != 0 {
            link.push_str(&format!("&revision={rev}"))
        }
        if reader {
            link.push_str("&read=1")
        }
        if f.is_object() {
            f["previewUrl"] = json!(link)
        }
    };
    row["ready"] = json!(!catalog.is_null());
    for k in ["topics", "keywords", "extracts", "topicEvidence"] {
        row[k] = json!(catalog[k].as_array().cloned().unwrap_or_default());
    }
    for hit in row["extracts"].as_array_mut().unwrap() {
        cite(hit)
    }
    for t in row["topicEvidence"].as_array_mut().unwrap() {
        if let Some(hits) = t["evidence"].as_array_mut() {
            for hit in hits {
                cite(hit)
            }
        }
    }
    row["bibliography"] = catalog["bibliography"].clone();
    if row["bibliography"].is_object() {
        if row["bibliography"]["evidence"].is_object() {
            cite(&mut row["bibliography"]["evidence"])
        } else {
            row["bibliography"]["evidence"] = Value::Null
        }
    }
    row["topicModelOutcome"] = catalog["topicModelOutcome"].clone();
    Ok(Json(row))
}
fn norm(v: &[f64]) -> f64 {
    v.iter().map(|x| x * x).sum::<f64>().sqrt()
}
fn centroid(v: &Value) -> Vec<f64> {
    let rows: Vec<Vec<f64>> = serde_json::from_value(v.clone()).unwrap_or_default();
    let mut sum = vec![0.0; rows.first().map_or(0, Vec::len)];
    for values in rows {
        let n = norm(&values);
        if n.is_finite() && n > 0.0 && sum.len() == values.len() {
            for (s, x) in sum.iter_mut().zip(values) {
                *s += x / n
            }
        }
    }
    let n = norm(&sum);
    if n > 0.0 {
        sum.iter_mut().for_each(|s| *s /= n);
        sum
    } else {
        vec![]
    }
}
#[derive(Deserialize)]
struct Filter {
    keyword: String,
    #[serde(rename = "folderId")]
    folder: Option<Uuid>,
}
async fn related(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Filter>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let term = text(&json!(q.keyword))?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let term: String = sqlx::query_scalar("SELECT normalize($1::text,NFC)")
        .bind(term)
        .fetch_one(&mut *a.tx)
        .await?;
    if let Some(folder) = q.folder {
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
    let rows: Vec<Value> = sqlx::query_scalar(concat!(
        "SELECT to_jsonb(x) FROM (",
        include_str!("../../platform/sql/tree.sql"),
        include_str!("../../platform/sql/topic-files.sql"),
        include_str!("sql/relations.sql"),
        ") x"
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(q.folder)
    .bind(&term)
    .bind(rag::enabled().then(rag::model_id))
    .fetch_all(&mut *a.tx)
    .await?;
    let Some(center) = rows.iter().find(|r| r["key"] == term) else {
        return Ok(Json(json!({"center":null,"related":[]})));
    };
    let vector = centroid(&center["samples"]);
    let mut ranked = vec![];
    for r in rows.iter().filter(|r| r["key"] != term) {
        let shared = r["shared"].as_f64().unwrap_or(0.0);
        let union = center["count"].as_f64().unwrap_or_default()
            + r["count"].as_f64().unwrap_or_default()
            - shared;
        let co = if union > 0.0 { shared / union } else { 0.0 };
        let other = centroid(&r["samples"]);
        let semantic = if vector.len() == other.len() {
            vector
                .iter()
                .zip(other)
                .map(|(x, y)| x * y)
                .sum::<f64>()
                .clamp(0.0, 1.0)
        } else {
            0.0
        };
        let weight = 0.7 * co + 0.3 * semantic;
        if shared > 0.0 || semantic >= 0.75 {
            ranked.push((weight,shared,json!({"key":r["key"],"label":r["label"],"count":r["count"],"shared":r["shared"],"co":co,"semantic":semantic,"weight":weight})))
        }
    }
    ranked.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then(b.1.total_cmp(&a.1))
            .then(a.2["key"].as_str().cmp(&b.2["key"].as_str()))
    });
    let mut free = 2;
    let related = ranked
        .into_iter()
        .filter_map(|(_, shared, v)| {
            if shared == 0.0 {
                if free == 0 {
                    return None;
                }
                free -= 1
            }
            Some(v)
        })
        .take(6)
        .collect::<Vec<_>>();
    Ok(Json(
        json!({"center":{"key":center["key"],"label":center["label"],"count":center["count"]},"related":related}),
    ))
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/files/{id}/catalog", get(read).post(save))
        .route("/api/keywords/relations", get(related))
}
