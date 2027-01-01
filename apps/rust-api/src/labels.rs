use super::*;
use cloud_auth::bad;
use std::time::Instant;
use unicode_normalization::UnicodeNormalization;

// Resolve labels inside the authenticated space. A name collision never picks a
// project implicitly. Personal resources are joined by owner, not just label ID.
pub async fn query(app: &Server, a: &mut Actor, args: &Value, evidence: bool) -> Result<Value> {
    let start = Instant::now();
    let q = args["label"].as_str().unwrap_or("").trim();
    if q.is_empty() || q.chars().any(|c| c.is_ascii_control()) || q.encode_utf16().count() > 100 {
        return Err(Error(Code::BAD_REQUEST));
    }
    if evidence
        && (args.get("mail").is_some()
            || args.get("weekly").is_some() && args["weekly"]["mode"] != "wbs_gitlab")
        && !a.allows(&["mail:read"])
    {
        return Err(Error(Code::FORBIDDEN));
    }
    if evidence
        && (args
            .get("includeOutsideTeam")
            .is_some_and(|v| !v.is_boolean())
            || args.get("teamQuestion").is_some_and(|v| {
                v.as_str()
                    .is_none_or(|t| t.trim().is_empty() || t.trim().encode_utf16().count() > 1000)
            }))
    {
        return Err(bad());
    }
    let outside = evidence && args["includeOutsideTeam"] == true;
    let mut labels = resolve_label(a, q).await?;
    if labels.len() != 1 {
        let matches: Vec<_> = labels.iter().map(|x| &x["name"]).collect();
        return Ok(if evidence {
            json!({"status":"label_unresolved","nextAction":if matches.is_empty(){"check_label_name"}else{"confirm_label"},"matches":matches,"sources":[]})
        } else {
            json!({"matches":matches})
        });
    }
    let label = labels.remove(0);
    if evidence
        && ["mail", "weekly", "wbs", "myboxFilename", "googleSvnFocus"]
            .iter()
            .any(|k| args.get(*k).is_some())
    {
        return Err(Error(Code::NOT_IMPLEMENTED));
    }
    let id = records::id(&label["id"])?;
    let mut team:Vec<Value>=sqlx::query_scalar(concat!(include_str!("tree.sql")," SELECT jsonb_build_object('id',f.artcl_idntfr,'path',f.path,'folder',f.s3_objt_key IS NULL) FROM tree f JOIN team_item_label tl ON tl.item_id=f.artcl_idntfr WHERE tl.space_id=$1 AND tl.label_id=$4 LIMIT 51"))
        .bind(a.space).bind(a.uid).bind(true).bind(id).fetch_all(&mut *a.tx).await?;
    let more = team.len() > 50;
    team.truncate(50);
    let question = args[if evidence { "teamQuestion" } else { "question" }].as_str();
    let mut hits = json!({"results":[]});
    let mut status = "unavailable";
    if team.is_empty() {
        status = "not_linked";
        hits["status"] = json!(if rag::enabled() {
            "no_team_items"
        } else {
            "unavailable"
        });
    } else if !rag::enabled() {
        hits["status"] = json!("unavailable");
    } else if let Some(text) = question {
        let limit = if evidence {
            4
        } else {
            args["limit"].as_i64().unwrap_or(5)
        };
        if !(1..=8).contains(&limit) {
            return Err(Error(Code::BAD_REQUEST));
        }
        hits = rag::scoped(
            app,
            a,
            &json!({"question":text,"limit":limit}),
            true,
            Some(id),
        )
        .await?;
        hits.as_object_mut().unwrap().remove("citations");
        hits.as_object_mut().unwrap().remove("nextAction");
        status = if hits["results"][0].is_null() {
            "no_match"
        } else {
            "ok"
        };
    }
    if evidence {
        let mut sources = vec![];
        let mut checked = vec![];
        let projects = if args.get("gitlab").is_some() {
            linked(a, &label).await?
        } else {
            vec![]
        };
        let mut notices = vec![];
        if let Some(text) = question {
            let items: Vec<_> = hits["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| json!({"id":h["fileId"],"citation":h["previewUrl"],"text":h["text"]}))
                .collect();
            sources.push(json!({"source":"team","scope":"label","status":status,"limited":items.len()==4,"items":items,"ms":start.elapsed().as_millis() as u64}));
            if status == "not_linked" {
                notices.push(json!({"source":"team","reason":"no_accessible_label_link","nextAction":if outside{"report_outside_team_separately"}else{"suggest_label_management_or_request_outside_search"}}));
            }
            collect_revisions(&hits, false, &mut checked)?;
            if outside {
                let start = Instant::now();
                let mut items = vec![];
                let mut limited = false;
                let mut status = "unavailable";
                if rag::enabled() {
                    let rows = team_rows(a, id, None).await?;
                    limited = rows.len() > 50;
                    let ids: Vec<_> = rows.iter().filter(|r| !r.2).take(50).map(|r| r.0).collect();
                    status = "no_match";
                    if !ids.is_empty() {
                        let hits = rag::outside(app, a, text, &ids).await?;
                        collect_revisions(&hits, true, &mut checked)?;
                        for h in hits["results"].as_array().ok_or_else(bad)? {
                            items.push(json!({"id":h["fileId"],"citation":h["previewUrl"],"text":h["text"]}));
                        }
                        if !items.is_empty() {
                            status = "ok";
                        }
                        limited |= items.len() == 4;
                    }
                }
                sources.push(json!({"source":"team","scope":"outside_label","status":status,"limited":limited,"items":items,"ms":start.elapsed().as_millis() as u64}));
            }
        }
        let mut count = None;
        if let Some(req) = args.get("gitlab") {
            let n = project_sources(app, a, req, &projects, &mut sources).await?;
            count = Some(n);
            if projects.is_empty() {
                notices.push(json!({"source":"gitlab","reason":"no_accessible_label_link","nextAction":"check_plugin_grant_and_label"}));
            }
            if linked(a, &label).await? != projects {
                return Err(Error(Code::FORBIDDEN));
            }
        }
        if resolve_label(a, q).await? != [label.clone()] {
            return Err(Error(Code::FORBIDDEN));
        }
        if !checked.is_empty() {
            let valid = team_rows(a, id, Some(checked.iter().map(|r| r.0).collect())).await?;
            if checked.iter().any(|r| !valid.contains(r)) {
                return Err(Error(Code::FORBIDDEN));
            }
        }
        let mut response = json!({"label":label["name"],"notices":notices,"sources":sources,"elapsedMs":start.elapsed().as_millis() as u64,"bindingLimit":3,
           "answerFormat":"Use one short line per requested source with fact, exact reference and pending check. No preamble, duplicate summary or separate reference list. State missing links once. Do not broaden scope.",
           "scopeNote":"Mail is an INBOX keyword match only. Google/SVN shows changed paths only. GitLab checks the latest page. No match is not proof of absence."});
        if let Some(n) = count {
            response["gitlabBindings"] = json!(n);
        }
        return Ok(response);
    }
    let google:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('bindingId',b.id,'folder',b.mcp_review_label,'directory',b.directory) FROM google_svn_binding b JOIN personal_drive_connection d ON d.id=b.drive_id JOIN personal_item_label l ON l.drive_id=d.id AND l.item_id=b.folder_id WHERE d.account_id=$1 AND l.label_id=$2 AND b.mcp_review_label IS NOT NULL")
        .bind(a.uid).bind(id).fetch_all(&mut *a.tx).await?;
    let mut projects = records::projects(a, true).await?;
    projects.retain(|p| {
        p["labels"]
            .as_array()
            .is_some_and(|ls| ls.contains(&label["id"]))
    });
    let mut terms = vec![&label["name"]];
    if let Some(aliases) = label["aliases"].as_array() {
        terms.extend(aliases);
    }
    let mut result = json!({"label":label,"team":team,"moreTeam":more,"googleSvn":google,"gitlab":projects,"mailTerms":terms});
    if question.is_some() {
        result["teamEvidence"] = hits;
    }
    Ok(result)
}

async fn resolve_label(a: &mut Actor, q: &str) -> Result<Vec<Value>> {
    let labels:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'name',name,'aliases',aliases,'description',description,'inherit',inherit) FROM drive_label WHERE space_id=$1 AND (lower(name)=lower(normalize($2::text,NFC)) OR EXISTS(SELECT FROM unnest(aliases) a WHERE lower(a)=lower(normalize($2::text,NFC))))")
       .bind(a.space).bind(q).fetch_all(&mut *a.tx).await?;
    Ok(labels)
}

type Revision = (Uuid, i64, bool);

fn collect_revisions(hits: &Value, outside: bool, checked: &mut Vec<Revision>) -> Result<()> {
    for h in hits["results"].as_array().ok_or_else(bad)? {
        checked.push((
            records::id(&h["fileId"])?,
            h["revision"].as_i64().ok_or_else(bad)?,
            !outside,
        ));
    }
    Ok(())
}

// Only a user-requested outside search can add an unlinked file. The path must
// contain the label or an alias, and the normal tree and AI policy still apply.
async fn team_rows(a: &mut Actor, label: Uuid, ids: Option<Vec<Uuid>>) -> Result<Vec<Revision>> {
    Ok(sqlx::query_as(concat!(include_str!("tree.sql"),"
      SELECT f.artcl_idntfr,f.cn_ver_no::bigint,EXISTS(
        SELECT FROM team_item_label t WHERE t.space_id=$1 AND t.label_id=l.id
          AND (t.item_id=f.artcl_idntfr OR (l.inherit AND t.item_id=ANY(f.ids)))
      ) FROM tree f JOIN drive_label l ON l.id=$4 AND l.space_id=$1
      WHERE f.s3_objt_key IS NOT NULL AND CASE WHEN $5::uuid[] IS NOT NULL THEN f.artcl_idntfr=ANY($5)
        ELSE EXISTS(SELECT FROM unnest(array_prepend(l.name,l.aliases)) n
          WHERE btrim(n)<>'' AND strpos(lower(normalize(array_to_string(f.path,'/'))),lower(normalize(n)))>0) END
      ORDER BY f.artcl_idntfr LIMIT 51"))
      .bind(a.space).bind(a.uid).bind(true).bind(label).bind(ids).fetch_all(&mut *a.tx).await?)
}

async fn linked(a: &mut Actor, label: &Value) -> Result<Vec<Value>> {
    let mut projects = records::projects(a, true).await?;
    projects.retain(|p| {
        p["labels"]
            .as_array()
            .is_some_and(|ls| ls.contains(&label["id"]))
    });

    Ok(projects)
}
fn norm(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}
fn term(s: &Value) -> Result<String> {
    let text = s.as_str().ok_or_else(bad)?.trim();
    if text.is_empty()
        || text.encode_utf16().count() > 100
        || text.chars().any(|c| c.is_ascii_control())
    {
        return Err(bad());
    }
    Ok(norm(text))
}
fn git_hits(
    page: &Value,
    p: &Value,
    kind: &str,
    terms: &[String],
    date: Option<&str>,
) -> (Vec<Value>, bool) {
    let mut hits = vec![];
    for r in page["items"].as_array().into_iter().flatten() {
        let stamp = r["committed_date"]
            .as_str()
            .or_else(|| r["created_at"].as_str())
            .unwrap_or("");
        if date.is_some_and(|d| !stamp.starts_with(d)) {
            continue;
        }
        let title = r["title"].as_str().unwrap_or("");
        let body = r["text"].as_str().unwrap_or("");
        let haystack = norm(&format!("{title} {body}"));
        let score = terms
            .iter()
            .filter(|t| haystack.contains(t.as_str()))
            .count();
        if score == 0 {
            continue;
        }
        let (path, id) = if kind == "commits" {
            ("commit", r["id"].as_str().unwrap_or("").to_owned())
        } else {
            (
                kind,
                r["iid"].as_i64().map(|x| x.to_string()).unwrap_or_default(),
            )
        };
        if id.is_empty() || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        let text = [stamp, title, r["state"].as_str().unwrap_or(""), body]
            .into_iter()
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let text = String::from_utf16_lossy(&text.encode_utf16().take(1600).collect::<Vec<_>>());
        let item = json!({"id":format!("{}/{}",p["bindingId"].as_str().unwrap(),id),
          "citation":format!("{}/{}/-/{}/{}",p["origin"].as_str().unwrap(),p["path"].as_str().unwrap(),path,id),"text":text});
        hits.push((
            score,
            item,
            r["truncated"] == true || body.encode_utf16().count() > 1400,
        ));
    }
    hits.sort_by_key(|h| std::cmp::Reverse(h.0));
    let limited = page["nextPage"].as_u64().is_some_and(|n| n > 0)
        || hits.len() > 3
        || hits.iter().any(|h| h.2);
    (hits.into_iter().take(3).map(|h| h.1).collect(), limited)
}

async fn project_sources(
    app: &Server,
    a: &mut Actor,
    req: &Value,
    projects: &[Value],
    sources: &mut Vec<Value>,
) -> Result<usize> {
    let kind = req
        .get("kind")
        .map_or(Some("commits"), Value::as_str)
        .ok_or_else(bad)?;
    if !matches!(kind, "issues" | "commits" | "merge_requests") {
        return Err(bad());
    }
    let terms = req["terms"]
        .as_array()
        .filter(|v| (1..=6).contains(&v.len()))
        .ok_or_else(bad)?
        .iter()
        .map(term)
        .collect::<Result<Vec<_>>>()?;
    let filter = req.get("project").map(term).transpose()?;
    let date = req
        .get("date")
        .map(|d| d.as_str().ok_or_else(bad))
        .transpose()?;
    if let Some(d) = date {
        if d.len() != 10
            || !d.is_ascii()
            || !d.bytes().enumerate().all(|(i, c)| {
                if i == 4 || i == 7 {
                    c == b'-'
                } else {
                    c.is_ascii_digit()
                }
            })
        {
            return Err(bad());
        }
        let month =
            time::Month::try_from(d[5..7].parse::<u8>().map_err(|_| bad())?).map_err(|_| bad())?;
        time::Date::from_calendar_date(
            d[..4].parse().map_err(|_| bad())?,
            month,
            d[8..].parse().map_err(|_| bad())?,
        )
        .map_err(|_| bad())?;
    }
    let selected: Vec<_> = projects
        .iter()
        .filter(|p| {
            filter
                .as_ref()
                .is_none_or(|v| norm(p["path"].as_str().unwrap_or("")).contains(v))
        })
        .collect();
    if selected.is_empty() {
        sources.push(json!({"source":"gitlab","scope":"label","status":if projects.is_empty(){"not_linked"}else{"no_match"},"items":[],"limited":false,"ms":0}));
    }
    for p in selected.iter().take(3) {
        let start = Instant::now();
        let (items, limited, status) = match gitlab::read(
            app,
            a,
            &json!({"bindingId":p["bindingId"],"kind":kind}),
            true,
        )
        .await
        {
            Ok(page) => {
                let (hits, limited) = git_hits(&page, p, kind, &terms, date);
                let status = if hits.is_empty() { "no_match" } else { "ok" };
                (hits, limited, status)
            }
            Err(_) => (vec![], true, "unavailable"),
        };
        sources.push(json!({"source":"gitlab","scope":"label","status":status,"items":items,"limited":limited,"ms":start.elapsed().as_millis() as u64}));
    }
    Ok(selected.len())
}
