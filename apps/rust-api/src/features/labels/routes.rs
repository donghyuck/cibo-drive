use crate::*;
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
    let week = if evidence { args.get("weekly") } else { None };
    if let Some(w) = week {
        weekly::validate(w)?;
        if outside
            || [
                "mail",
                "gitlab",
                "wbs",
                "googleSvnFocus",
                "myboxFilename",
                "teamQuestion",
            ]
            .iter()
            .any(|k| args.get(*k).is_some())
        {
            return Err(bad());
        }
    }
    let full = week.is_some_and(|w| w["mode"] != "wbs_gitlab");
    let id = records::id(&label["id"])?;
    let mut team:Vec<Value>=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',f.artcl_idntfr,'path',f.path,'folder',f.s3_objt_key IS NULL) FROM tree f JOIN team_item_label tl ON tl.item_id=f.artcl_idntfr WHERE tl.space_id=$1 AND tl.label_id=$4 LIMIT 51"))
        .bind(a.space).bind(a.uid).bind(true).bind(id).fetch_all(&mut *a.tx).await?;
    let more = team.len() > 50;
    team.truncate(50);
    let weekly_question = week.filter(|_| full).map(|w| {
        format!(
            "{} {} {} 주간 진행 실적 지연 이슈 요청 일정",
            label["name"].as_str().unwrap_or(""),
            w["start"].as_str().unwrap(),
            w["end"].as_str().unwrap()
        )
    });
    let question = weekly_question
        .as_deref()
        .or_else(|| args[if evidence { "teamQuestion" } else { "question" }].as_str());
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
        let projects = if args.get("gitlab").is_some() || week.is_some() {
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
        let need_links =
            week.is_some() || args.get("wbs").is_some() || args.get("googleSvnFocus").is_some();
        let links = if need_links {
            bindings(a, id).await?
        } else {
            vec![]
        };
        let plans = source_links(app, a, &links, args, &mut sources).await?;
        if let Some(req) = args.get("myboxFilename") {
            let name = term(req)?;
            let time = Instant::now();
            sources.push(match mybox::evidence(app, a, id, &name).await {
                Ok((hits, limited, unlinked)) => group(
                    "mybox",
                    if unlinked { "not_linked" } else { "" },
                    hits,
                    limited,
                    time,
                ),
                Err(_) => group("mybox", "unavailable", vec![], true, time),
            });
        }
        let mut count = None;
        if let Some(w) = week {
            if full {
                sources.push(
                    mail_source(a, &label, w, true)
                        .await
                        .unwrap_or_else(|_| group("mail", "unavailable", vec![], true, start)),
                );
                if links.is_empty() {
                    sources.push(group("svn", "not_linked", vec![], false, start));
                }
                for b in links.iter().take(3) {
                    sources.push(
                        history_source(app, a, b, w, links.len() > 3)
                            .await
                            .unwrap_or_else(|_| group("svn", "unavailable", vec![], true, start)),
                    );
                }
            }
            let selected: Vec<_> = projects
                .iter()
                .filter(|p| {
                    w["verifyIssues"]["project"].as_str().is_none_or(|name| {
                        p["path"]
                            .as_str()
                            .is_some_and(|s| s == name || s.rsplit('/').next() == Some(name))
                    })
                })
                .collect();
            if w.get("verifyIssues").is_some() && selected.len() != 1 {
                return Ok(
                    json!({"status":"select_project","nextAction":"Select one authorized project by its full path before checking issue numbers.","matches":projects.iter().map(|p| &p["path"]).collect::<Vec<_>>(),"sources":[]}),
                );
            }
            count = Some(selected.len());
            if selected.is_empty() {
                sources.push(group("gitlab", "not_linked", vec![], false, start));
            }
            for p in selected.iter().take(3) {
                sources.push(
                    weekly_project(app, a, p, w, selected.len() > 3)
                        .await
                        .unwrap_or_else(|_| group("gitlab", "unavailable", vec![], true, start)),
                );
            }
        }
        if let Some(req) = args.get("gitlab") {
            let n = project_sources(app, a, req, &projects, &mut sources).await?;
            count = Some(n);
        }
        if let Some(m) = args.get("mail") {
            words(&m["terms"])?;
            if !matches!(m["provider"].as_str(), Some("bizbee" | "naver")) {
                return Err(bad());
            }
            sources.push(
                mail_source(a, &label, m, false)
                    .await
                    .unwrap_or_else(|_| group("mail", "unavailable", vec![], true, start)),
            );
        }
        if count.is_some() && linked(a, &label).await? != projects
            || need_links && bindings(a, id).await? != links
        {
            return Err(Error(Code::FORBIDDEN));
        }
        for s in &sources {
            if s["status"] == "not_linked" {
                let action = match s["source"].as_str().unwrap_or("") {
                    "wbs" => "select_workbook_in_google_plugin",
                    "svn" => "allow_svn_history_in_google_plugin",
                    "team" if outside => "report_outside_team_separately",
                    "team" => "suggest_label_management_or_request_outside_search",
                    _ => "check_plugin_grant_and_label",
                };
                notices.push(json!({"source":s["source"],"reason":"no_accessible_label_link","nextAction":action}));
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
        if let Some(w) = week {
            response.as_object_mut().unwrap().remove("bindingLimit");
            let mut report = weekly::summarize(w, plans, &sources, true);
            response["sources"] = weekly::deliver(&mut report, &sources);
            response["weekly"] = report;
            response["nextAction"]=json!("answer_now: Use the full weekly.coverage totals and cite the selected task cells. Do not repeat this call to expand rows or recheck missing links, mail, counts or limitations. Report gaps as unconfirmed.");
            response["scopeNote"] = json!(if full {
                "WBS and team documents are snapshots. GitLab and SVN are limited to recent entries. Mail matches are leads. Only matching Sent headers confirm direct replies. Absence is inconclusive."
            } else {
                "Selected WBS and linked GitLab issues only. GitLab is limited to recent updates. Ignore other services."
            });
            response["answerFormat"]=json!("Use weekly.coverage totals and cite WBS cells and issue references. State missing evidence. Issue closure, candidate matches and percentages cannot confirm implementation or weekly changes.");
            return Ok(response);
        }
        if need_links {
            response["googleSvnBindings"] = json!(links.len());
        }
        if let Some(spec) = args.get("wbs") {
            response["asOf"] = spec["asOf"].clone();
            response["comparison"] = weekly::summarize(spec, plans, &sources, false);
            response["answerFormat"]=json!("Cite the workbook, sheet, row, dates and planned vs reported rates. Cite issues and dated mail separately. An unmatched task is not proof of omission.");
        }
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
    Ok(sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql"),"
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

fn group(source: &str, status: &str, items: Vec<Value>, limited: bool, start: Instant) -> Value {
    let state = if !status.is_empty() {
        status
    } else if items.is_empty() {
        "no_match"
    } else {
        "ok"
    };
    json!({"source":source,"scope":if source=="mail"{"keyword_only"}else{"label"},"status":state,"limited":limited,"items":items,"ms":start.elapsed().as_millis() as u64})
}
fn words(v: &Value) -> Result<Vec<String>> {
    v.as_array()
        .filter(|ts| (1..=6).contains(&ts.len()))
        .ok_or_else(bad)?
        .iter()
        .map(term)
        .collect()
}
fn cells(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

async fn bindings(a: &mut Actor, label: Uuid) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar("SELECT jsonb_build_object('id',b.id,'drive',d.id,'root',b.root_id,'label',b.mcp_review_label,'folder',b.folder_id,'wbs',b.mcp_wbs_file,'directory',b.directory,'history',b.mcp_history,'state',jsonb_build_object('ignore',coalesce(b.sync_state->'ignore','[]'::jsonb)),'svn',s.id,'revision',b.xmin::text,'identity',d.provider_identity_hash,'peer',s.xmin::text)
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
       .bind(a.uid).bind(a.space).bind(label).bind(&a.digest).fetch_all(&mut *a.tx).await?)
}

async fn mail_source(a: &mut Actor, label: &Value, m: &Value, weekly: bool) -> Result<Value> {
    let start = Instant::now();
    let provider = if weekly {
        "bizbee"
    } else {
        m["provider"]
            .as_str()
            .filter(|s| matches!(*s, "bizbee" | "naver"))
            .ok_or_else(bad)?
    };
    let terms = if weekly { vec![] } else { words(&m["terms"])? };
    let accounts = records::mail(a, true).await?;
    let options = |v: &Value| {
        cells(&v["connections"])
            .iter()
            .filter(|p| {
                p["provider"] == provider && m.get("connectionId").is_none_or(|id| p["id"] == *id)
            })
            .map(|p| p["id"].clone())
            .collect::<Vec<_>>()
    };
    let ids = options(&accounts);
    if ids.len() != 1 {
        return Ok(group(
            "mail",
            if ids.is_empty() {
                "unavailable"
            } else {
                "select_account"
            },
            vec![],
            false,
            start,
        ));
    }
    let mut names = vec![label["name"].clone()];
    names.extend_from_slice(cells(&label["aliases"]));
    if weekly {
        if let Some(s) = m.get("projectName") {
            names.push(s.clone());
        }
        names.extend_from_slice(cells(&m["abbreviations"]));
    }
    let mut items = vec![];
    let mut limited = false;
    let mut seen = std::collections::HashSet::new();
    let mut requests = vec![];
    let mut queries = names.clone();
    if weekly {
        queries.extend_from_slice(cells(&m["keywords"]));
    }
    let max = if weekly { 10 } else { 2 };
    for name in queries.iter().take(if weekly { 12 } else { 3 }) {
        let mut query = json!({"connectionId":ids[0],"folder":"INBOX","query":name,"limit":30});
        if let Some(s) = m.get(if weekly { "start" } else { "since" }) {
            let day = weekly::iso(s)?;
            query["since"] = if weekly {
                json!(day.previous_day().ok_or_else(bad)?.to_string())
            } else {
                s.clone()
            };
        }
        let found = mailbox::call(a, &query, "search_mail", true).await?;
        limited |= found["totalMatches"].as_u64().unwrap_or(0) > 30;
        let mut matches = vec![];
        for msg in cells(&found["messages"]) {
            let title = norm(msg["subject"].as_str().unwrap_or(""));
            let score = terms.iter().filter(|q| title.contains(q.as_str())).count();
            if (weekly && weekly::within(m, &msg["date"]) || score > 0)
                && seen.insert(msg["uid"].to_string())
            {
                matches.push((score, msg));
            }
        }
        matches.sort_by_key(|x| std::cmp::Reverse(x.0));
        limited |= matches.len() + items.len() > max;
        for (_, msg) in matches.into_iter().take(max - items.len()) {
            let q = json!({"connectionId":ids[0],"folder":"INBOX","uid":msg["uid"],"uidValidity":found["uidValidity"],"messageRef":msg["messageRef"]});
            let read = mailbox::call(a, &q, "read_mail", true).await?;
            if read["subject"] != msg["subject"] {
                return Err(Error(Code::CONFLICT));
            }
            let raw = read["text"].as_str().unwrap_or("");
            let current = if weekly {
                current_message(raw)
            } else {
                raw.to_owned()
            };
            let text = current.as_str();
            if weekly
                && (!weekly::within(m, &read["date"])
                    || !anchored(&names, msg["subject"].as_str().unwrap_or(""), text))
            {
                limited |= read["truncated"] == true;
                continue;
            }
            let truncated = read["truncated"] == true || text.encode_utf16().count() > 1800;
            limited |= truncated;
            let uid = msg["uid"].to_string();
            let epoch = found["uidValidity"].as_str().unwrap_or("");
            let subject = read["subject"].as_str().unwrap_or("");
            let citation = format!(
                "{} · INBOX · {} · {} · UID {} · UIDVALIDITY {}",
                provider,
                read["date"].as_str().unwrap_or(""),
                subject,
                uid,
                epoch
            );
            let mut item = json!({"id":format!("{}/INBOX/{}/{}/{}",ids[0].as_str().unwrap_or(""),epoch,uid,msg["messageRef"].as_str().unwrap_or("")),"citation":citation,"text":text.chars().take(1800).collect::<String>(),"truncated":truncated});
            if weekly {
                let head = subject.trim_start().to_lowercase();
                let title = if ["re:", "fw:", "fwd:", "답장:", "전달:"]
                    .iter()
                    .any(|p| head.starts_with(*p))
                {
                    ""
                } else {
                    subject
                };
                let body = text
                    .split_whitespace()
                    .filter(|s| !s.starts_with("https://") && !s.starts_with("http://"))
                    .collect::<Vec<_>>()
                    .join(" ");
                let combined = norm(&format!("{title} {body}"));
                let request = [
                    "요청",
                    "회신 바랍",
                    "회신 주세",
                    "회신해",
                    "부탁",
                    "해 주세",
                    "please",
                    "could you",
                    "request",
                    "?",
                    "？",
                ]
                .iter()
                .any(|s| combined.contains(*s));
                item["request"] = json!(request);
                item["text"] = json!(format!(
                    "{subject}\n{}",
                    text.chars().take(1600).collect::<String>()
                ));
                if request {
                    let recipients = if cells(&read["replyTo"]).is_empty() {
                        &read["from"]
                    } else {
                        &read["replyTo"]
                    };
                    requests.push(json!({"messageId":read["messageId"],"recipients":recipients,"date":read["date"]}));
                }
            }
            items.push(item);
        }
        if items.len() == max || !weekly && !items.is_empty() {
            break;
        }
    }
    if !requests.is_empty() {
        let replies = mailbox::replies(a, &ids[0], &requests, m)
            .await
            .unwrap_or(Value::Null);
        for (i, item) in items
            .iter_mut()
            .filter(|x| x["request"] == true)
            .enumerate()
        {
            item["reply"] = replies
                .get(i)
                .cloned()
                .unwrap_or_else(|| json!({"status":"unconfirmed"}));
            limited |= item["reply"]["status"] == "unconfirmed";
        }
    }
    if ids != options(&records::mail(a, true).await?) {
        return Err(Error(Code::FORBIDDEN));
    }
    Ok(group("mail", "", items, limited, start))
}

async fn source_links(
    app: &Server,
    a: &mut Actor,
    links: &[Value],
    args: &Value,
    out: &mut Vec<Value>,
) -> Result<Vec<Value>> {
    let weekly = args.get("weekly").is_some();
    let mut plans = vec![];
    if let Some(w) = args.get("weekly").or_else(|| args.get("wbs")) {
        if !weekly {
            words(&w["terms"])?;
            weekly::iso(&w["asOf"])?;
        }
        if links.is_empty() {
            out.push(group("wbs", "not_linked", vec![], false, Instant::now()));
        }
        for b in links.iter().take(3) {
            let start = Instant::now();
            if !b["wbs"].is_string() {
                out.push(group("wbs", "not_linked", vec![], false, start));
                continue;
            }
            let Ok(file) = cloud::bindings::workbook(app, a, b).await else {
                out.push(group("wbs", "unavailable", vec![], true, start));
                continue;
            };
            let tasks = weekly::tasks(cells(&file["rows"]), w, weekly)?;
            let limited = links.len() > 3 || !weekly && tasks.len() > 12;
            let prefix = format!(
                "{} · v{}",
                file["path"].as_str().unwrap_or(""),
                file["version"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| file["version"].to_string())
            );
            let suffix = format!(
                "https://drive.google.com/open?id={}",
                file["id"].as_str().unwrap_or("")
            );
            let mut items = vec![];
            if weekly && !tasks.is_empty() {
                items.push(json!({"id":file["id"],"citation":format!("{prefix} · {suffix}"),"text":json!({"analyzedRows":tasks.len(),"detail":"weekly.tasks","totals":"weekly.coverage"}).to_string()}));
            }
            for mut task in tasks.into_iter().take(if weekly { 5000 } else { 12 }) {
                let citation = format!(
                    "{prefix} · {}!{} · {suffix}",
                    task["sheet"].as_str().unwrap_or(""),
                    task["row"]
                );
                if !weekly {
                    items
                        .push(json!({"id":file["id"],"citation":citation,"text":task.to_string()}));
                }
                task["citation"] = json!(citation);
                plans.push(task);
            }
            out.push(group("wbs", "", items, limited, start));
        }
    }
    if let Some(focus) = args.get("googleSvnFocus") {
        let terms = words(focus)?;
        if links.is_empty() {
            out.push(group(
                "google_svn",
                "not_linked",
                vec![],
                false,
                Instant::now(),
            ));
        }
        for b in links.iter().take(3) {
            let start = Instant::now();
            let Ok(data) = svn::call(
                app,
                a,
                "review_google_svn_changes",
                &json!({"bindingId":b["id"],"focus":focus}),
            )
            .await
            else {
                out.push(group("google_svn", "unavailable", vec![], true, start));
                continue;
            };
            let mut hits: Vec<_> = cells(&data["items"])
                .iter()
                .filter(|x| x["relevant"] == true && x["folder"] == false)
                .collect();
            hits.sort_by_key(|x| {
                std::cmp::Reverse(
                    terms
                        .iter()
                        .filter(|t| norm(x["path"].as_str().unwrap_or("")).contains(t.as_str()))
                        .count(),
                )
            });
            let limited = links.len() > 3 || hits.len() > 5 || !data["nextOffset"].is_null();
            let items=hits.into_iter().take(5).map(|x|json!({"id":b["id"],"citation":format!("{}/{}",b["label"].as_str().unwrap_or(""),x["path"].as_str().unwrap_or("")),"metadataOnly":true,"text":json!({"path":x["path"],"status":x["status"],"reason":x["reason"],"svn":b["directory"],"checkedAt":data["checkedAt"]}).to_string()})).collect();
            out.push(group("google_svn", "", items, limited, start));
        }
    }
    Ok(plans)
}

async fn weekly_project(
    app: &Server,
    a: &mut Actor,
    p: &Value,
    w: &Value,
    many: bool,
) -> Result<Value> {
    let start = Instant::now();
    let numbers = cells(&w["verifyIssues"]["numbers"]);
    let mut all = vec![];
    let mut limited = many;
    let mut reports = Value::Null;
    if numbers.is_empty() {
        let page = gitlab::read(
            app,
            a,
            &json!({"bindingId":p["bindingId"],"kind":"issues"}),
            true,
        )
        .await?;
        limited |= !page["nextPage"].is_null();
        all.extend_from_slice(cells(&page["items"]));
    } else {
        for iid in numbers {
            let page = gitlab::read(
                app,
                a,
                &json!({"bindingId":p["bindingId"],"kind":"issue","iid":iid}),
                true,
            )
            .await?;
            let entry = &page["items"][0];
            if entry["iid"] != *iid {
                return Err(Error(Code::CONFLICT));
            }
            if !all.contains(entry) {
                all.push(entry.clone());
            }
        }
        reports = gitlab::inspect(
            app,
            a,
            &json!({"project":p["path"],"issueNumbers":numbers,"includeAcceptance":true}),
        )
        .await
        .unwrap_or(Value::Null);
        limited |= reports.is_null();
    }
    let mut items = vec![];
    for r in all {
        let overdue = r["state"] == "opened"
            && r["due_date"]
                .as_str()
                .is_some_and(|d| d < w["end"].as_str().unwrap_or(""));
        if numbers.is_empty()
            && !overdue
            && !["created_at", "updated_at", "closed_at", "due_date"]
                .iter()
                .any(|f| weekly::within(w, &r[*f]))
        {
            continue;
        }
        let Some(iid) = r["iid"].as_u64() else {
            continue;
        };
        let body = r["text"].as_str().unwrap_or("");
        limited |= r["truncated"] == true || body.chars().count() > 700;
        let mut item = json!({"id":format!("{}/{}",p["bindingId"].as_str().unwrap_or(""),iid),"citation":format!("{}/{}/-/issues/{}",p["origin"].as_str().unwrap_or(""),p["path"].as_str().unwrap_or(""),iid),
            "issue":{"state":r["state"],"due":r["due_date"],"overdue":overdue},
            "text":json!({"title":r["title"],"state":r["state"],"created":r["created_at"],"updated":r["updated_at"],"closed":r["closed_at"],"due":r["due_date"],"description":body.chars().take(700).collect::<String>()}).to_string()});
        if !numbers.is_empty() {
            item["implementation"]=cells(&reports["issues"]).iter().find(|v|v["iid"]==iid).cloned().unwrap_or_else(||json!({"implementation":"unverified","requiresReview":true,"reason":"lookup_failed"}));
        }
        items.push(item);
    }
    limited |= items.len() > 10;
    items.truncate(10);
    Ok(group("gitlab", "", items, limited, start))
}

async fn history_source(
    app: &Server,
    a: &Actor,
    b: &Value,
    w: &Value,
    many: bool,
) -> Result<Value> {
    let start = Instant::now();
    if b["history"] != true {
        return Ok(group("svn", "not_linked", vec![], false, start));
    }
    let data = dav::label_history(app, a, b).await?;
    let entries = cells(&data["revisions"]);
    let mut limited = many || entries.len() >= 20;
    let mut items = vec![];
    for e in entries.iter().filter(|v| weekly::within(w, &v["date"])) {
        let msg = e["message"].as_str().unwrap_or("");
        limited |= msg.chars().count() > 500;
        let rev = e["revision"].as_str().unwrap_or("");
        items.push(json!({"id":format!("{}/{}",b["id"].as_str().unwrap_or(""),rev),
          "citation":format!("{} · r{} · {}",b["directory"].as_str().unwrap_or(""),rev,e["date"].as_str().unwrap_or("")),
          "text":format!("{} · {}",e["author"].as_str().unwrap_or(""),msg.chars().take(500).collect::<String>())}));
    }
    limited |= items.len() > 10;
    items.truncate(10);
    Ok(group("svn", "", items, limited, start))
}

fn current_message(raw: &str) -> String {
    raw.lines()
        .take_while(|line| {
            let s = line.trim_start().to_lowercase();
            !(s.starts_with('>')
                || s.starts_with("보낸 사람:")
                || s.starts_with("on ") && s.contains("wrote:")
                || s.starts_with("--")
                    && (s.contains("original message") || s.contains("forwarded message")))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn anchored(names: &[Value], subject: &str, current: &str) -> bool {
    let text = norm(&format!("{subject}\n{current}"));
    names
        .iter()
        .filter_map(Value::as_str)
        .map(norm)
        .any(|anchor| {
            !anchor.trim().is_empty()
                && text.match_indices(&anchor).any(|(i, _)| {
                    !anchor.is_ascii()
                        || !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric())
                            && !text[i + anchor.len()..]
                                .starts_with(|c: char| c.is_ascii_alphanumeric())
                })
        })
}

#[test]
fn quoted_mail_is_not_project_evidence() {
    let labels = [json!("Arc")];
    assert!(!anchored(
        &labels,
        "March",
        &current_message("please check\n> Arc request")
    ));
    assert!(anchored(
        &labels,
        "Request",
        &current_message("Arc review\n--- Original Message")
    ));
}
