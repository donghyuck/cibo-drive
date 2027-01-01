use super::*;
use std::time::Instant;

// Resolve labels inside the authenticated space. A name collision never picks a
// project implicitly. Personal resources are joined by owner, not just label ID.
pub async fn query(app: &Server, a: &mut Actor, args: &Value, evidence: bool) -> Result<Value> {
    let start = Instant::now();
    let q = args["label"].as_str().unwrap_or("").trim();
    if q.is_empty() || q.encode_utf16().count() > 100 {
        return Err(Error(Code::BAD_REQUEST));
    }
    if evidence
        && (args["includeOutsideTeam"] == true
            || [
                "mail",
                "weekly",
                "wbs",
                "myboxFilename",
                "gitlab",
                "googleSvnFocus",
            ]
            .iter()
            .any(|k| args.get(*k).is_some()))
    {
        return Err(Error(Code::NOT_IMPLEMENTED));
    }
    let mut labels:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',id,'name',name,'aliases',aliases,'description',description,'inherit',inherit) FROM drive_label WHERE space_id=$1 AND (lower(name)=lower(normalize($2::text,NFC)) OR EXISTS(SELECT FROM unnest(aliases) a WHERE lower(a)=lower(normalize($2::text,NFC))))")
       .bind(a.space).bind(q).fetch_all(&mut *a.tx).await?;
    if labels.len() != 1 {
        let matches: Vec<_> = labels.iter().map(|x| &x["name"]).collect();
        return Ok(if evidence {
            json!({"status":"label_unresolved","nextAction":if matches.is_empty(){"check_label_name"}else{"confirm_label"},"matches":matches,"sources":[]})
        } else {
            json!({"matches":matches})
        });
    }
    let label = labels.remove(0);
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
        hits["status"] = json!(if rag::port().is_some() {
            "no_team_items"
        } else {
            "unavailable"
        });
    } else if rag::port().is_none() {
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
        let mut notices = vec![];
        if question.is_some() {
            let items: Vec<_> = hits["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| json!({"id":h["fileId"],"citation":h["previewUrl"],"text":h["text"]}))
                .collect();
            sources.push(json!({"source":"team","scope":"label","status":status,"limited":items.len()==4,"items":items,"ms":start.elapsed().as_millis() as u64}));
            if status == "not_linked" {
                notices.push(json!({"source":"team","reason":"no_accessible_label_link","nextAction":"suggest_label_management_or_request_outside_search"}));
            }
        }
        return Ok(
            json!({"label":label["name"],"notices":notices,"sources":sources,"elapsedMs":start.elapsed().as_millis() as u64,"bindingLimit":3,
           "answerFormat":"Use one short line per requested source with fact, exact reference and pending check. No preamble, duplicate summary or separate reference list. State missing links once. Do not broaden scope.",
           "scopeNote":"Mail is an INBOX keyword match only. Google/SVN shows changed paths only. GitLab checks the latest page. No match is not proof of absence."}),
        );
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
