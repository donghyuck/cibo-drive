use super::service::{centroid, text};
use crate::features::catalog::repo;
use crate::*;
use cloud_auth::{bad, denied};
async fn save(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    repo::verify_editor(&mut a.tx, a.space, a.uid)
        .await?
        .ok_or_else(denied)?;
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
    let permitted: bool = repo::drive_access(&mut a.tx, a.space, a.uid, id).await?;
    if !permitted {
        return Err(denied());
    }
    if repo::save_catalog()
        .bind(a.space)
        .bind(id)
        .bind(kind)
        .bind(project)
        .execute(&mut *a.tx)
        .await?
        .rows_affected()
        != 1
    {
        return Err(bad());
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
async fn read(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let mut row: Value = repo::read_catalog(&mut a.tx, a.space, a.uid, id).await?;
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
    let term: String = repo::normalize_terms()
        .bind(term)
        .fetch_one(&mut *a.tx)
        .await?;
    if let Some(folder) = q.folder {
        repo::verify_related(&mut a.tx, a.space, a.uid, folder).await?;
    }
    let rows: Vec<Value> = repo::related_books()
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
