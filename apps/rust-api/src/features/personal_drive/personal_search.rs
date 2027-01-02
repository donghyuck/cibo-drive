use super::*;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
fn fold(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}
pub(super) async fn remember(
    a: &mut management::Account,
    id: Uuid,
    root: &str,
    parent: &str,
    item: &Value,
) -> Result<()> {
    sqlx::query("UPDATE personal_drive_connection p SET recent_uploads=jsonb_build_array(jsonb_build_object('root_id',$3::text,'item_id',$4::text,'folded_name',$5::text,'parent_id',$6::text,'uploaded_at',statement_timestamp()))||COALESCE((SELECT jsonb_agg(u.entry ORDER BY u.pos) FROM jsonb_array_elements(p.recent_uploads) WITH ORDINALITY AS u(entry,pos) WHERE u.entry->>'item_id'<>$4 AND (u.entry->>'uploaded_at')::timestamptz>statement_timestamp()-interval '7 days'),'[]'::jsonb) WHERE p.id=$1 AND p.account_id=$2").bind(id).bind(a.uid).bind(root).bind(string(&item["id"])?).bind(fold(string(&item["name"])?)).bind(parent).execute(&mut *a.tx).await?;
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct Search {
    q: Option<String>,
    connection: Option<Uuid>,
    root: Option<String>,
    stream: Option<String>,
}
async fn indexed(app: &Server, d: &Drive, root: &str, question: &str) -> Result<Vec<String>> {
    let escaped: String = question
        .replace('\'', "''")
        .bytes()
        .map(|b| format!("%{b:02X}"))
        .collect();
    let url = format!(
        "{}/search(q='{escaped}')?$top=20&$select=id,file",
        d.base(root)?
    );
    let page = request(app.http.get(url).bearer_auth(&d.access)).await?;
    Ok(page["value"]
        .as_array()
        .ok_or_else(upstream)?
        .iter()
        .filter(|v| v["file"].is_object())
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .take(20)
        .collect())
}
async fn gather(app: &Server, h: &HeaderMap, q: &Search) -> Result<Value> {
    let mut a = management::member(app, h, false).await?;
    let question = q.q.as_deref().unwrap_or("").trim();
    if question.is_empty() || question.encode_utf16().count() > 200 {
        return Err(bad());
    }
    let key = fold(question);
    let scoped = q.connection.is_some();
    if scoped {
        valid(q.root.as_deref().ok_or_else(bad)?, false)?;
    }
    let drives:Vec<(Uuid,Value)>=sqlx::query_as("SELECT id,jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots FROM personal_drive_connection WHERE account_id=$1 AND provider='onedrive' AND root_id IS NOT NULL AND ($2::uuid IS NULL OR id=$2) ORDER BY id").bind(a.uid).bind(q.connection).fetch_all(&mut *a.tx).await?;
    if scoped && drives.is_empty() {
        return Err(missing());
    }
    a.tx.commit().await?;
    let mut results = Vec::new();
    let mut failures = Vec::new();
    if !scoped && a.space.is_some() {
        let team = actor(app, h, false).await?;
        if team.uid != a.uid || Some(team.space) != a.space {
            return Err(denied());
        }
        match discovery::find(team, question, None, false, Some(20), 0, None).await {
            Ok(hits) => {
                for hit in hits {
                    let id = string(&hit["id"])?;
                    results.push(json!({"id":id,"name":hit["name"],"location":hit["location"],"source":hit["location"][0].as_str().unwrap_or("Cibo Drive"),"href":format!("/api/files/{id}")}));
                }
            }
            Err(_) => failures
                .push(json!({"source":"Cibo Drive","reason":"팀 저장소를 검색하지 못했습니다."})),
        }
    }
    for (id, roots) in drives {
        let mut current = management::member(app, h, false).await?;
        if current.uid != a.uid {
            return Err(denied());
        }
        let loaded = Drive::load(app, &mut current, id, "/onedrive/").await;
        current.tx.commit().await?;
        let mut seen = HashSet::new();
        let roots = roots.as_array().ok_or_else(upstream)?;
        if scoped && !roots.iter().any(|r| r["id"].as_str() == q.root.as_deref()) {
            return Err(missing());
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        for r in roots
            .iter()
            .filter(|r| !scoped || r["id"].as_str() == q.root.as_deref())
        {
            let root = valid(string(&r["id"])?, false)?;
            let source = format!("OneDrive · {}", string(&r["name"])?);
            let before = results.len();
            let scan = async {
                let d = loaded.as_ref().map_err(|_| upstream())?;
                if !d.roots.contains(r) {
                    return Err(missing());
                }
                let mut candidates:Vec<String>=sqlx::query_scalar("SELECT item_id FROM personal_drive_connection p CROSS JOIN LATERAL jsonb_to_recordset(p.recent_uploads) AS u(root_id text,item_id text,folded_name text,uploaded_at timestamptz) WHERE p.id=$1 AND p.account_id=$2 AND u.root_id=$3 AND u.uploaded_at>now()-interval '7 days' AND strpos(u.folded_name,$4)>0 ORDER BY uploaded_at DESC LIMIT 20").bind(id).bind(a.uid).bind(root).bind(&key).fetch_all(&app.pool).await?;
                let args = Args::default();
                let (direct, index) = tokio::join!(
                    d.list(app, root, &args, false, None),
                    indexed(app, d, root, question)
                );
                if let Ok((rows, _)) = direct {
                    for f in rows {
                        if f["folder"] == false && fold(string(&f["name"])?).contains(&key) {
                            candidates.push(string(&f["id"])?.to_owned())
                        }
                    }
                }
                let mut failed = index.is_err();
                let ranked = index.unwrap_or_default();
                candidates.retain(|i| !ranked.contains(i));
                candidates.extend(ranked.iter().cloned());
                for item in candidates {
                    if seen.contains(&item) {
                        continue;
                    }
                    let chain = match d.chain(app, root, &item).await {
                        Ok(c) => c,
                        Err(Error(Code::NOT_FOUND | Code::FORBIDDEN)) => continue,
                        Err(_) => {
                            failed = true;
                            continue;
                        }
                    };
                    let f = chain.last().ok_or_else(missing)?;
                    if d.folder(f)
                        || (!ranked.contains(&item) && !fold(string(&f["name"])?).contains(&key))
                    {
                        continue;
                    }
                    let mut hit = if scoped { d.public(f) } else { json!({}) };
                    let params = url::form_urlencoded::Serializer::new(String::new())
                        .append_pair("root", root)
                        .append_pair("item", &item)
                        .finish();
                    hit["id"] = json!(item);
                    hit["name"] = f["name"].clone();
                    hit["location"] = json!([r["name"]]);
                    hit["source"] = json!(source);
                    hit["href"] = json!(format!("/api/personal-drives/{id}/open?{params}"));
                    seen.insert(item);
                    results.push(hit);
                }
                if failed {
                    Err(upstream())
                } else {
                    Ok(())
                }
            };
            if !matches!(tokio::time::timeout_at(deadline, scan).await, Ok(Ok(()))) {
                failures.push(json!({"source":source,"reason":if before==results.len(){"OneDrive를 검색하지 못했습니다. 연결 상태를 확인하세요."}else{"일부 OneDrive 검색 결과만 확인했습니다."}}))
            }
        }
        if let Ok(d) = loaded {
            sqlx::query("SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider_identity_hash=$3 AND NOT reauth_required AND jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name))||additional_roots=$4").bind(id).bind(a.uid).bind(d.identity).bind(json!(d.roots)).fetch_one(&app.pool).await?;
        }
    }
    let end = management::member(app, h, false).await?;
    if end.uid != a.uid || end.space != a.space {
        return Err(denied());
    }
    Ok(json!({"results":results,"failures":failures}))
}
pub(super) async fn search(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<Search>,
) -> Result<Response> {
    let output = gather(&app, &h, &q).await?;
    if q.stream.as_deref() != Some("1") {
        return Ok(Json(output).into_response());
    }
    let mut events = String::new();
    for row in output["results"].as_array().into_iter().flatten() {
        events.push_str(&format!(
            "data: {}\n\n",
            json!({"results":[row],"failures":[],"done":false})
        ));
    }
    events.push_str(&format!(
        "data: {}\n\n",
        json!({"results":output["results"],"failures":output["failures"],"done":true})
    ));
    Ok((
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "private, no-store, no-transform"),
        ],
        events,
    )
        .into_response())
}
