use crate::*;
use std::collections::HashSet;

fn bad() -> Error {
    Error(Code::BAD_REQUEST)
}
fn number(args: &Value, key: &str, default: i64, low: i64, high: i64) -> Result<i64> {
    args.get(key)
        .map_or(Some(default), Value::as_i64)
        .filter(|v| (low..=high).contains(v))
        .ok_or_else(bad)
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn pattern(terms: &[String]) -> Option<String> {
    if terms.is_empty() {
        return None;
    }
    Some(
        terms
            .iter()
            .map(|s| {
                if s.bytes().all(|c| c.is_ascii_alphanumeric()) {
                    return format!("\\m{s}\\M");
                }
                let mut literal = String::new();
                for c in s.chars() {
                    if r".*+?^$()[]{}|\".contains(c) {
                        literal.push('\\');
                    }
                    literal.push(c);
                }
                literal
            })
            .collect::<Vec<_>>()
            .join("|"),
    )
}

pub async fn covers(a: &mut Actor, args: &Value) -> Result<Value> {
    let items = list(&args["items"]);
    if !(1..=8).contains(&items.len()) {
        return Err(bad());
    }
    let mut ids = Vec::new();
    let mut revisions = Vec::new();
    for item in items {
        ids.push(records::id(&item["fileId"])?);
        revisions.push(number(item, "revision", -1, 0, i32::MAX as i64)? as i32);
    }
    let found:Value=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql"),"
      SELECT coalesce(jsonb_object_agg(a.artcl_idntfr,CASE WHEN $6 THEN replace(encode(t.thmb_img,'base64'),chr(10),'') END),'{}'::jsonb)
      FROM tree a JOIN unnest($4::uuid[],$5::int[]) requested(id,rev) ON a.artcl_idntfr=requested.id AND a.cn_ver_no=requested.rev
      LEFT JOIN doc_artcl_txt t USING(artcl_idntfr)
      WHERE a.s3_objt_key IS NOT NULL AND lower(a.artcl_nm) ~ '[.](pdf|epub|docx|pptx|md|txt)$'
      AND EXISTS(SELECT FROM mcp_acs_tkn t WHERE t.tkn_sha256=$7 AND t.acnt_idntfr=$2 AND t.doc_space_idntfr=$1
        AND t.expry_dt>now() AND t.pkce_challenge IS NULL)"))
      .bind(a.space).bind(a.uid).bind(true).bind(ids).bind(revisions).bind(args["includeImages"]!=false).bind(&a.digest)
      .fetch_one(&mut *a.tx).await?;
    Ok(found)
}

fn link(id: &str, rev: i64, segment: &Value, offset: u64, len: usize, reader: bool) -> String {
    let mut url = format!("{}/?file={id}", cloud_auth::origin());
    if segment.is_number() {
        url.push_str(&format!("&segment={segment}&offset={offset}&length={len}"));
        if rev != 0 {
            url.push_str(&format!("&revision={rev}"));
        }
    }
    if reader {
        url.push_str("&read=1");
    }
    url
}
fn project(book: &Value, args: &Value, work: bool, compact: bool, direct: bool) -> Result<Value> {
    let id = book["id"].as_str().ok_or_else(bad)?;
    let name = book["name"].as_str().ok_or_else(bad)?;
    let rev = book["revision"].as_i64().ok_or_else(bad)?;
    let reader = [".md", ".pdf", ".epub"]
        .iter()
        .any(|s| name.to_lowercase().ends_with(s));
    let mut evidence = Vec::new();
    for s in list(&book["samples"]) {
        let text: String = s["text"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(if compact { 160 } else { 320 })
            .collect();
        let location = match s["unit"].as_str() {
            Some("chapter") => records::citation(name, s),
            unit => format!(
                "{}{}",
                s["start"],
                match unit {
                    Some("page") => "페이지",
                    Some("line") => "줄",
                    Some("paragraph") => "문단",
                    _ => "",
                }
            ),
        };
        let url = link(
            id,
            rev,
            &s["segment"],
            s["offset"].as_u64().unwrap_or(0),
            text.chars().count(),
            reader,
        );
        evidence.push(json!({"text":text,"location":location,"previewUrl":url}));
    }
    let mut contents = vec![];
    let mut toc = vec![];
    for item in list(&book["contents"]).iter().chain(list(&book["outline"])) {
        contents.push(&item["label"]);
        if !item["segment"].is_null() {
            toc.push(
                json!({"label":item["label"],"previewUrl":link(id,rev,&item["segment"],0,0,true)}),
            );
        }
    }
    let rank = book["rank"].as_u64().unwrap_or(4) as usize;
    let title = book["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(name);
    let mut out = json!({"fileId":id,"root":book["root"],"revision":rev,"name":name,"title":title,"author":book["author"],
        "matchedIn":(["title","toc","body","semantic","selected"].get(rank)),"hasCover":book["cover"]==true,
        "evidence":evidence,"totalSegments":book["segments"],"coverage":if evidence.is_empty(){"no_evidence"}else{"sampled"},
        "indexStatus":book["idx_stts_cd"],"previewUrl":if reader{link(id,rev,&Value::Null,0,0,true)}else{format!("{}/api/files/{id}",cloud_auth::origin())}});
    if book["idx_stts_cd"] == "ready" && book["idx_mdl_nm"] != rag::model_id() {
        out["indexStatus"] = json!("different_model");
    }
    if args["includeCover"] == true && book["cover"] == true {
        out["coverUrl"] = json!(format!(
            "{}/api/files/{id}/thumbnail?revision={rev}",
            cloud_auth::origin()
        ));
    }
    if work {
        out["documentType"] = book["document_type"].clone();
        out["project"] = book["project"].clone();
    }
    if work || (!compact && !list(&book["catalog"]["topics"]).is_empty()) {
        out["topics"] = json!(list(&book["catalog"]["topics"]));
    }
    let entry = &book["catalog"]["extracts"][0];
    if let Some(t) = entry["text"].as_str() {
        out["summary"] = json!({"text":t,"previewUrl":link(id,rev,&entry["segment"],entry["offset"].as_u64().unwrap_or(0),t.chars().count(),reader),"coverage":"sampled"});
    }
    if !compact || !toc.is_empty() {
        out["toc"] = json!(toc);
    }
    if compact {
        out["format"] = json!(name.rsplit('.').next().unwrap_or("").to_uppercase());
        out["relevance"] = json!(if rank < 2
            || (!direct && rank == 2 && book["topical_sections"].as_i64().unwrap_or(0) >= 4)
        {
            "direct"
        } else if rank < 4 {
            "adjacent"
        } else {
            "selected"
        });
        for (k, size) in [("root", 64), ("title", 100), ("author", 60)] {
            if let Some(v) = out[k].as_str() {
                let short: String = v.chars().take(size).collect();
                out[k] = json!(short);
            }
        }
    } else {
        out["contents"] = json!(contents);
        out["extractionStatus"] = book["prcs_stts_cd"].clone();
        out["readMore"] = json!({"fileId":id,"offset":0});
    }
    Ok(out)
}
pub async fn compare(app: &Server, a: &mut Actor, args: &Value, ai: bool) -> Result<Value> {
    let q = args["question"].as_str().ok_or_else(bad)?.trim();
    if q.is_empty() || q.encode_utf16().count() > 2000 {
        return Err(bad());
    }
    let folder = args.get("folderId").map(records::id).transpose()?;
    let files = args
        .get("fileIds")
        .map(|v| list(v).iter().map(records::id).collect::<Result<Vec<_>>>())
        .transpose()?;
    if files.as_ref().is_some_and(|v| v.is_empty() || v.len() > 30) {
        return Err(bad());
    }
    let compact = ai && args["responseMode"] == "compact";
    let limit = if ai {
        number(args, "limit", 8, 1, 8)?
    } else {
        5
    };
    let offset = if ai {
        number(args, "offset", 0, 0, 1000000)?
    } else {
        0
    };
    let samples = if ai {
        number(args, "evidencePerBook", if compact { 1 } else { 3 }, 1, 3)?
    } else {
        2
    };
    let terms = rag::terms(q);
    let mut topics = if let Some(s) = args["topic"].as_str() {
        vec![s.trim().to_lowercase()]
    } else if files.is_some() || folder.is_some() {
        vec![]
    } else {
        terms.clone()
    };
    for alias in list(&args["topicAliases"]) {
        topics.push(alias.as_str().ok_or_else(bad)?.trim().to_lowercase());
    }
    if topics.len() > 24
        || topics
            .iter()
            .any(|s| s.is_empty() || s.chars().count() > 200)
    {
        return Err(bad());
    }
    let literals = (!topics.is_empty()
        && topics
            .iter()
            .all(|s| s.chars().all(|c| c == ' ' || ('가'..='힣').contains(&c))))
    .then_some(&topics);
    let types = args["documentType"].as_str().map(|s| {
        if s == "development" {
            vec![s, "design", "specification", "test_report"]
        } else {
            vec![s]
        }
    });
    let keyword = args["keyword"].as_str().map(|s| s.trim().to_lowercase());
    let work = !ai
        || args["includeWorkDocuments"] == true
        || types.is_some()
        || keyword.is_some()
        || args["project"].is_string();
    let toc = [
        "목차",
        "차례",
        "table of contents",
        "toc",
        "chapter outline",
    ]
    .iter()
    .any(|s| q.to_lowercase().contains(s));
    let include_toc = ai && args["includeToc"].as_bool().unwrap_or(!compact || toc);
    let include_cover = ai && args["includeCover"].as_bool().unwrap_or(!compact);
    let model = rag::model_id();
    let vector = rag::embedding(app, q).await?;
    let norm = vector
        .iter()
        .map(|v| (*v as f64).powi(2))
        .sum::<f64>()
        .sqrt();
    let [navigation, prose]: [String; 2] =
        serde_json::from_str(include_str!("book-patterns.json")).unwrap();
    let sql = if ai {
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
    };
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(&mut *a.tx)
        .await?;
    let page: Value = sqlx::query_scalar(sql)
        .bind(a.space)
        .bind(vector)
        .bind(folder)
        .bind(files)
        .bind(&a.digest)
        .bind(pattern(&topics))
        .bind(limit)
        .bind(offset)
        .bind(&model)
        .bind(&terms)
        .bind(include_toc)
        .bind(include_cover)
        .bind(samples)
        .bind(norm)
        .bind(work)
        .bind(types)
        .bind(args["project"].as_str())
        .bind(toc)
        .bind(navigation)
        .bind(pattern(&terms))
        .bind(prose)
        .bind(literals)
        .bind(keyword)
        .bind(false)
        .bind(q)
        .fetch_one(&mut *a.tx)
        .await?;
    let books = list(&page["books"])
        .iter()
        .map(|b| project(b, args, work, compact, page["direct_metadata"] == true))
        .collect::<Result<Vec<_>>>()?;
    let next = offset + books.len() as i64;
    let mut out = json!({"books":books,"totalCandidates":page["total"],"nextOffset":(next<page["total"].as_i64().unwrap_or(0)).then_some(next)});
    if page["limited"] == true {
        out["semanticScopeLimited"] = json!(true);
    }
    Ok(out)
}

// Find a maximum set of distinct sources, preferring the highest-scoring
// evidence when multiple assignments provide the same document coverage.
fn assign(
    targets: &[Value],
    used: &mut HashSet<Uuid>,
    path: &mut Vec<Option<usize>>,
    cost: f64,
    best: &mut (usize, f64, Vec<Option<usize>>),
) {
    if path.len() == targets.len() {
        if used.len() > best.0 || (used.len() == best.0 && cost < best.1) {
            *best = (used.len(), cost, path.clone());
        }
        return;
    }
    let hits = list(&targets[path.len()]["results"]);
    for (i, h) in hits.iter().enumerate() {
        let Ok(id) = records::id(&h["fileId"]) else {
            continue;
        };
        let gap = (hits[0]["rankScore"].as_f64().unwrap_or(0.)
            - h["rankScore"].as_f64().unwrap_or(0.))
        .max(0.);
        if gap > 0.14 || h["text"].as_str().unwrap_or("").trim().is_empty() || !used.insert(id) {
            continue;
        }
        path.push(Some(i));
        assign(targets, used, path, cost + gap + i as f64 * 0.01, best);
        path.pop();
        used.remove(&id);
    }
    path.push(None);
    assign(targets, used, path, cost, best);
    path.pop();
}
pub async fn evidence(app: &Server, a: &mut Actor, args: &Value) -> Result<Value> {
    let questions = list(&args["questions"]);
    let hints = list(&args["hints"]);
    let limit = number(args, "limit", 5, 1, 5)?;
    if !(2..=4).contains(&questions.len()) || (!hints.is_empty() && questions.len() != hints.len())
    {
        return Err(bad());
    }
    let fields = evidence::fields(args)?;
    let mut targets = vec![];
    let mut citations = vec![];
    let mut distinct = HashSet::new();
    let mut seen = HashSet::new();
    for (i, q) in questions.iter().enumerate() {
        let text = q.as_str().ok_or_else(bad)?.trim();
        if !seen.insert(text) {
            return Err(bad());
        }
        let mut request = json!({"question":text,"limit":limit});
        let mut identity = json!({"status":"unscoped"});
        let hint = hints.get(i).unwrap_or(&Value::Null);
        if !hint.is_null() {
            if !hint.is_object()
                || hint
                    .get("verification")
                    .is_some_and(|v| !matches!(v.as_str(), Some("facts" | "end" | "full")))
                || hint.get("requiredTitle").is_some()
                    && (hint.get("fileId").is_some() || hint.get("filenameTerms").is_some())
            {
                return Err(bad());
            }
            if let Some(concepts) = hint.get("concepts") {
                evidence::fields(&json!({"fields":concepts}))?;
            }
            if let Some(id) = hint.get("fileId") {
                request["fileId"] = json!(records::id(id)?);
                identity = json!({"status":"specified","fileId":id});
                if hint.get("expectedRevision").is_some() {
                    identity["expectedRevision"] =
                        json!(number(hint, "expectedRevision", -1, 0, i32::MAX as i64)?);
                }
            } else if hint.get("expectedRevision").is_some() {
                return Err(bad());
            } else if hint.get("requiredTitle").is_some() || hint.get("filenameTerms").is_some() {
                identity = evidence::identity(a, hint).await?;
                if let Some(file) = identity.get("fileId") {
                    request["fileId"] = file.clone();
                } else if matches!(
                    identity["status"].as_str(),
                    Some("title_not_found" | "title_ambiguous")
                ) {
                    let mut t = json!({"index":i,"status":identity["status"],"identity":identity,"results":[]});
                    evidence::describe(&mut t, &fields);
                    targets.push(t);
                    continue;
                } else if identity["status"] == "ambiguous_filename_match"
                    && identity["moreCandidates"] == false
                {
                    request["candidateIds"] = json!(list(&identity["candidates"])
                        .iter()
                        .map(|c| &c["fileId"])
                        .collect::<Vec<_>>());
                }
            }
        }
        let found = rag::search(app, a, &request, true).await?;
        let hits = list(&found["results"]);
        if request.get("candidateIds").is_some()
            && hits.iter().any(|h| {
                !list(&identity["candidates"])
                    .iter()
                    .any(|c| c["fileId"] == h["fileId"] && c["revision"] == h["revision"])
            })
            || identity["expectedRevision"].is_number()
                && hits
                    .iter()
                    .any(|h| h["revision"] != identity["expectedRevision"])
        {
            let mut t =
                json!({"index":i,"status":"revision_changed","identity":identity,"results":[]});
            evidence::describe(&mut t, &fields);
            targets.push(t);
            continue;
        }
        for (j, h) in hits.iter().enumerate() {
            distinct.insert(records::id(&h["fileId"])?);
            let mut c = found["citations"][j].clone();
            c["targetIndex"] = json!(i);
            citations.push(c);
        }
        let mut target = json!({"index":i,"status":"ok","identity":identity,"results":hits});
        evidence::describe(&mut target, &fields);
        if found["groups"].is_array() {
            target["groups"] = found["groups"].clone();
        }
        targets.push(target);
    }
    let mut best = (0, f64::INFINITY, vec![]);
    assign(&targets, &mut HashSet::new(), &mut vec![], 0., &mut best);
    let mut missing = vec![];
    let mut primary = vec![];
    let mut gaps = vec![];
    let mut weak = vec![];
    for (i, pick) in best.2.iter().enumerate() {
        if let Some(j) = pick {
            let hit = &targets[i]["results"][*j];
            let citation = citations
                .iter()
                .find(|c| c["targetIndex"] == i && c["resultIndex"] == *j)
                .map(|c| &c["markdown"]);
            primary.push(json!({"targetIndex":i,"resultIndex":j,"name":hit["name"],"revision":hit["revision"],"citation":citation}));
            let terms = rag::terms(questions[i].as_str().unwrap());
            let body = hit["text"].as_str().unwrap_or("").to_lowercase();
            let mut reasons = vec![];
            let hint = hints.get(i).unwrap_or(&Value::Null);
            let parts = list(&targets[i]["results"])
                .iter()
                .filter(|r| r["fileId"] == hit["fileId"] && r["revision"] == hit["revision"])
                .filter_map(|r| r["text"].as_str())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            let focused = list(&hint["concepts"]);
            let sufficient = if focused.is_empty() {
                !terms.is_empty() && terms.iter().all(|s| body.contains(s))
            } else {
                focused.iter().all(|c| {
                    std::iter::once(&c["label"])
                        .chain(list(&c["aliases"]))
                        .filter_map(Value::as_str)
                        .any(|s| parts.contains(&s.to_lowercase()))
                })
            };
            if !sufficient {
                weak.push(i);
                reasons.push("partial_concepts");
            }
            if list(&targets[i]["documents"]).iter().any(|doc| {
                doc["fileId"] == hit["fileId"]
                    && doc["revision"] == hit["revision"]
                    && (!list(&doc["unmatchedFieldIndexes"]).is_empty()
                        || list(&doc["conditionEvidence"])
                            .iter()
                            .any(|v| v["status"] == "unconfirmed"))
            }) {
                reasons.push("missing_fields");
            }
            if hint["verification"] == "full" {
                reasons.push("full_read_requested");
            }
            if hint["verification"] == "end" {
                reasons.push("unverified_end");
            }
            if !reasons.is_empty() {
                gaps.push(json!({"index":i,"reasons":reasons}));
            }
        } else {
            let mut reasons = vec![];
            if targets[i]["status"] != "ok" {
                reasons.push(targets[i]["status"].as_str().unwrap_or("revision_changed"));
            }
            reasons.push("missing_source");
            missing.push(i);
            primary.push(Value::Null);
            gaps.push(json!({"index":i,"reasons":reasons}));
        }
    }
    Ok(
        json!({"answerPlan":{"action":if gaps.is_empty(){"answer_now"}else{"verify_gaps"},"gaps":gaps,"verifiedEnds":[]},
        "primaryEvidence":primary,"citations":citations,"targets":targets,"expanded":[],"weakEvidence":weak,
        "primaryResultIndexes":best.2,"missingEvidence":missing,"distinctDocumentCount":distinct.len()}),
    )
}
