use super::*;
use cloud_auth::bad;
use std::collections::{HashMap, HashSet};
use time::{Date, Month};
use unicode_normalization::UnicodeNormalization;

fn norm(s: &str) -> String {
    s.nfc()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
}
fn date(s: &str) -> Option<Date> {
    let mut p = s.split(['.', '-', '/']);
    let y = p.next()?;
    if y.len() != 4 {
        return None;
    }
    let m = p.next()?.parse::<u8>().ok()?;
    let d = p.next()?.parse().ok()?;
    if p.next().is_some() {
        return None;
    }
    Date::from_calendar_date(y.parse().ok()?, Month::try_from(m).ok()?, d).ok()
}
fn excel(s: &str, epoch: bool) -> Option<String> {
    let s = s.trim();
    if let Some(day) = date(s) {
        return Some(day.to_string());
    }
    let n = s.parse::<f64>().ok()?;
    let min = if epoch { 0.0 } else { 61.0 };
    if !(min..=2900000.0).contains(&n) {
        return None;
    }
    Some(
        date(if epoch { "1904-01-01" } else { "1899-12-30" })?
            .checked_add(time::Duration::days(n as i64))?
            .to_string(),
    )
}
fn percent(s: &str) -> Option<f64> {
    let s = s.trim();
    let raw = s.strip_suffix('%').unwrap_or(s);
    if !raw.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || raw.starts_with('.')
        || raw.ends_with('.')
    {
        return None;
    }
    let n = raw.parse::<f64>().ok()?;
    let pct = if s.ends_with('%') || n > 1.0 {
        n
    } else {
        n * 100.0
    };
    (pct <= 100.0).then_some((pct * 100.0).round() / 100.0)
}

pub fn iso(v: &Value) -> Result<Date> {
    let s = v.as_str().ok_or_else(bad)?;
    date(s).filter(|d| d.to_string() == s).ok_or_else(bad)
}
pub fn validate(w: &Value) -> Result<()> {
    let (from, to) = (iso(&w["start"])?, iso(&w["end"])?);
    if to < from || (to - from).whole_days() > 6 || w.get("mode").is_some_and(|v| v != "wbs_gitlab")
    {
        return Err(bad());
    }
    if let Some(v) = w.get("verifyIssues") {
        if w["mode"] != "wbs_gitlab"
            || !v["numbers"].as_array().is_some_and(|ns| {
                (1..=3).contains(&ns.len())
                    && ns
                        .iter()
                        .all(|n| n.as_u64().is_some_and(|i| i > 0 && i <= 9007199254740991))
            })
        {
            return Err(bad());
        }
    }
    Ok(())
}

fn day_kst(v: &Value) -> Option<Date> {
    let Some(s) = v.as_str() else { return None };
    let Some(mut day) = s.get(..10).and_then(date) else {
        return None;
    };
    if s.len() > 10 {
        let Some(hour) = s.get(11..13).and_then(|s| s.parse::<i32>().ok()) else {
            return None;
        };
        let Some(min) = s.get(14..16).and_then(|s| s.parse::<i32>().ok()) else {
            return None;
        };
        let delta = if s.ends_with('Z') {
            0
        } else {
            let Some(z) = s.get(s.len().saturating_sub(6)..) else {
                return None;
            };
            let Some(hours) = z.get(1..3).and_then(|s| s.parse::<i32>().ok()) else {
                return None;
            };
            let Some(minutes) = z.get(4..6).and_then(|s| s.parse::<i32>().ok()) else {
                return None;
            };
            (hours * 60 + minutes) * if z.starts_with('-') { -1 } else { 1 }
        };
        let shift = (hour * 60 + min + 540 - delta).div_euclid(1440);
        let Some(kst) = day.checked_add(time::Duration::days(shift.into())) else {
            return None;
        };
        day = kst;
    }
    Some(day)
}
pub fn within(w: &Value, v: &Value) -> bool {
    let Some(day) = day_kst(v) else {
        return false;
    };
    iso(&w["start"]).is_ok_and(|d| day >= d) && iso(&w["end"]).is_ok_and(|d| day <= d)
}
fn field(s: &str) -> Option<&'static str> {
    Some(match norm(s).as_str() {
        "wbs" | "wbsid" | "작업id" | "업무id" => "id",
        "작업명" | "과업명" | "업무명" | "task" | "taskname" => "task",
        "담당자" | "담당직무" | "담당" | "책임자" | "owner" | "assignee" => "owner",
        "시작일" | "시작" | "계획시작일" | "예정시작일" | "계획시작" | "예정시작" | "start"
        | "startdate" => "start",
        "계획완료" | "계획완료일" | "종료예정일" | "계획종료" | "계획종료일" | "완료예정일"
        | "마감일" | "종료일" | "due" | "duedate" | "finish" => "due",
        "실제완료" | "실제완료일" | "실제종료" | "실제종료일" => "done",
        "진척률" | "진행률" | "공정률" | "실제진척률" | "실제진행률" | "실제공정률"
        | "실적진척률" | "실적진행률" | "실적공정률" | "실적률" | "progress" | "%complete" => {
            "progress"
        }
        "계획진척률" | "계획진행률" | "계획공정률" => "planned",
        "기준일" => "recorded",
        "기록구분" => "kind",
        "비고" | "설명" => "note",
        "상위업무" | "상위업무id" | "상위wbs" | "상위wbsid" | "parent" | "parentid" => {
            "parent"
        }
        "요구사항id" | "요구사항번호" | "요구번호" | "요구id" => "requirement",
        "화면번호" | "화면id" | "screenid" | "screen번호" => "screen",
        "기능명" | "기능" | "feature" => "feature",
        "완료기준" | "완료확인기준" | "완료·확인기준" | "검사기준" | "인수기준" => {
            "criteria"
        }
        key if ["산정률", "추정률", "예상진척률"]
            .iter()
            .any(|s| key.ends_with(s)) =>
        {
            "estimate"
        }
        _ => return None,
    })
}

pub fn tasks(rows: &[Value], spec: &Value, all: bool) -> Result<Vec<Value>> {
    let limit = if all { &spec["end"] } else { &spec["asOf"] };
    let day = iso(limit)?.to_string();
    let mut headers: HashMap<&str, HashMap<&str, &str>> = HashMap::new();
    let mut history: HashMap<(String, String), Value> = HashMap::new();
    let mut plans = vec![];
    for r in rows {
        let sheet = r["sheet"].as_str().ok_or_else(bad)?;
        let cells = r["cells"].as_object().ok_or_else(bad)?;
        let cols: HashMap<_, _> = cells
            .iter()
            .filter_map(|(k, v)| Some((field(v.as_str()?)?, k.as_str())))
            .collect();
        if ["선행id", "후행id"]
            .iter()
            .all(|n| cells.values().any(|v| norm(v.as_str().unwrap_or("")) == *n))
        {
            headers.remove(sheet);
            continue;
        }
        if cols.contains_key("task") {
            headers.insert(sheet, cols);
            continue;
        }
        let Some(h) = headers.get(sheet) else {
            continue;
        };
        let get = |k: &str| {
            h.get(k)
                .and_then(|c| cells.get(*c))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
        };
        let (id, name) = (get("id"), get("task"));
        if name.is_empty() {
            continue;
        }
        let num = r["row"].as_u64().ok_or_else(bad)?;
        let mut refs = json!({});
        for (k, c) in h {
            refs[*k] = json!(format!("{sheet}!{c}{num}"));
        }
        let actual = percent(get("progress"));
        let dates = |k: &str| excel(get(k), r["epoch"] == true);
        if h.contains_key("recorded")
            && !h.contains_key("due")
            && !id.is_empty()
            && actual.is_some()
        {
            let key = (id.to_string(), norm(name));
            if let Some(prev) = dates("recorded") {
                if prev <= day
                    && !["예상", "추정", "계획"]
                        .iter()
                        .any(|s| get("kind").contains(s))
                    && history
                        .get(&key)
                        .is_none_or(|v| v["day"].as_str().unwrap_or("") < prev.as_str())
                {
                    history.insert(key,json!({"day":prev,"actual":actual,"ref":refs["progress"],"kind":get("kind")}));
                }
            }
            continue;
        }
        if !h.contains_key("due")
            || spec["sheet"].as_str().is_some_and(|s| s != sheet)
            || !all
                && !spec["terms"].as_array().is_some_and(|terms| {
                    terms.iter().any(|v| {
                        v.as_str()
                            .is_some_and(|s| s == id || norm(name).contains(&norm(s)))
                    })
                })
        {
            continue;
        }
        let (due, done) = (dates("due"), dates("done"));
        let status = match due.as_ref() {
            None => "unknown_due",
            Some(d) if done.as_ref().is_some_and(|x| x <= &day) => {
                if done.as_ref().unwrap() > d {
                    "completed_late"
                } else {
                    "completed"
                }
            }
            Some(_) if actual == Some(100.0) => "reported_complete",
            Some(d) if *d >= day => "not_past_due",
            _ if actual.is_none() => "past_due_needs_confirmation",
            _ => "past_due_incomplete",
        };
        let mut missing = vec![];
        if get("owner").is_empty() {
            missing.push("owner");
        }
        if due.is_none() {
            missing.push("due");
        }
        if actual.is_none() {
            missing.push("current_progress");
        }
        let parent = if get("parent").is_empty() {
            id.rsplit_once('.').map(|v| v.0)
        } else {
            Some(get("parent"))
        };
        let mut task = json!({"id":(!id.is_empty()).then_some(id),"name":name,"owner":(!get("owner").is_empty()).then_some(get("owner")),"sheet":sheet,"row":num,"start":dates("start"),"due":due,"done":done,"actual":actual,"planned":percent(get("planned")),"estimate":percent(get("estimate")),"cells":refs,"status":status,"missing":missing,"isParent":false});
        if all {
            task["parentId"] = json!(parent);
            task["signals"] = json!([
                name,
                get("criteria"),
                get("feature"),
                get("screen"),
                get("requirement"),
                get("note")
            ]
            .join(" "));
            task["feature"] = json!(get("feature"));
        }
        plans.push(task);
    }
    let parents: HashSet<_> = plans
        .iter()
        .filter_map(|v| {
            Some((
                v["sheet"].as_str()?.to_owned(),
                v["parentId"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let ids: HashMap<_, _> = plans
        .iter()
        .filter_map(|t| {
            Some((
                (
                    t["sheet"].as_str()?.to_string(),
                    t["id"].as_str()?.to_string(),
                ),
                json!({"id":t["id"],"row":t["row"],"name":t["name"]}),
            ))
        })
        .collect();
    for t in &mut plans {
        let sheet = t["sheet"].as_str().unwrap().to_owned();
        let id = t["id"].as_str().unwrap_or("").to_owned();
        if let Some(h) = history.get(&(id.clone(), norm(t["name"].as_str().unwrap()))) {
            t["previous"] = h.clone();
        }
        t["isParent"] = json!(parents.contains(&(sheet.clone(), id)));
        if let Some(p) = ids.get(&(sheet, t["parentId"].as_str().unwrap_or("").to_owned())) {
            t["parent"] = p.clone();
        }
    }
    Ok(plans)
}

#[test]
fn kst_and_progress() {
    let w = json!({"start":"2026-12-26","end":"2027-01-01"});
    assert!(within(&w, &json!("2026-12-25T15:00:00Z")));
    assert!(!within(&w, &json!("2027-01-01T15:00:00Z")));
    assert!(validate(&json!({"start":"2026-12-25","end":"2027-01-01"})).is_err());
    assert_eq!(excel("61", false).as_deref(), Some("1900-03-01"));
    assert_eq!(excel("0", true).as_deref(), Some("1904-01-01"));
    let rows = json!([{"sheet":"WBS","row":1,"cells":{"A":"작업명","B":"완료예정일","C":"진척률"}},{"sheet":"WBS","row":2,"cells":{"A":"검색","B":"2026-12-30","C":"0.7"}},{"sheet":"WBS","row":3,"cells":{"A":"색인","B":"2026-12-30"}}]);
    let p = tasks(rows.as_array().unwrap(), &w, true).unwrap();
    assert_eq!(p[0]["actual"], 70.0);
    assert_eq!(p[0]["status"], "past_due_incomplete");
    assert_eq!(p[1]["status"], "past_due_needs_confirmation");
    assert_eq!(p[1]["cells"]["task"], "WBS!A3");
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub fn summarize(spec: &Value, mut plans: Vec<Value>, sources: &[Value], weekly: bool) -> Value {
    let partial = sources
        .iter()
        .any(|s| s["limited"] == true || s["status"] != "ok");
    let full = sources.iter().any(|s| s["source"] == "wbs")
        && sources
            .iter()
            .filter(|s| s["source"] == "wbs")
            .all(|s| s["limited"] == false && s["status"] == "ok");
    let mut refs = vec![];
    for s in sources {
        let key = s["source"].as_str().unwrap_or("");
        if matches!(key, "mail" | "gitlab" | "google_svn" | "mybox")
            || weekly && matches!(key, "team" | "svn")
        {
            for x in list(&s["items"]) {
                let mut body = x["text"].as_str().unwrap_or("").to_owned();
                if key == "mail" {
                    body.push_str(x["citation"].as_str().unwrap_or(""));
                }
                refs.push((key, x, norm(&body)));
            }
        }
    }
    let mut matched = HashSet::new();
    let mut sheets = std::collections::BTreeMap::<String, (usize, u64, u64)>::new();
    let known: HashSet<_> = plans
        .iter()
        .filter_map(|t| t["id"].as_str().map(str::to_uppercase))
        .collect();
    let issues: HashMap<_, _> = refs
        .iter()
        .filter(|(key, _, _)| weekly && *key == "gitlab")
        .filter_map(|(_, x, _)| {
            Some((
                x["citation"].as_str()?,
                issue_signals::Issue::parse(x["text"].as_str()?),
            ))
        })
        .collect();
    let mut priorities: [Vec<usize>; 6] = Default::default();
    for (i, t) in plans.iter_mut().enumerate() {
        let id = t["id"].as_str().unwrap_or("").to_lowercase();
        let title = norm(t["name"].as_str().unwrap_or(""));
        let mut links = vec![];
        for (key, x, body) in &refs {
            let exact = title.chars().count() >= 4 && body.contains(&title);
            if let Some(issue) = issues
                .get(x["citation"].as_str().unwrap_or(""))
                .filter(|_| *key == "gitlab")
            {
                if let Some((kind, why)) = issue.link(t, &known, exact) {
                    matched.insert(x["citation"].as_str().unwrap_or(""));
                    links.push(
                        json!({"source":key,"reference":x["citation"],"match":kind,"reason":[why]}),
                    );
                }
                continue;
            }
            let code = id.chars().count() >= 3
                && id.chars().any(|c| c.is_ascii_alphabetic())
                && body
                    .split(|c: char| !(c.is_alphanumeric() || matches!(c, '-' | '.' | '_')))
                    .any(|v| v == id);
            if exact || code {
                matched.insert(x["citation"].as_str().unwrap_or(""));
                if links.len() < 6 {
                    links.push(json!({"source":key,"reference":x["citation"],"match":if code{"id"}else{"name"}}));
                }
            }
        }
        let due = weekly && within(spec, &t["due"]);
        let complete = weekly && within(spec, &t["done"]);
        let key = t["sheet"].as_str().unwrap_or("").to_owned();
        let n = t["row"].as_u64().unwrap_or(0);
        let entry = sheets.entry(key).or_insert((0, n, n));
        entry.0 += 1;
        entry.1 = entry.1.min(n);
        entry.2 = entry.2.max(n);
        for (slot, include) in [
            t["status"] == "past_due_incomplete",
            due,
            complete,
            !links.is_empty(),
            t["status"] == "past_due_needs_confirmation",
            true,
        ]
        .into_iter()
        .enumerate()
        {
            if include {
                priorities[slot].push(i);
            }
        }
        t["dueThisWeek"] = json!(due);
        t["completedThisWeek"] = json!(complete);
        t["links"] = Value::Array(links);
    }
    let unmatched: Vec<_> = refs
        .iter()
        .filter(|(_, x, _)| !matched.contains(x["citation"].as_str().unwrap_or("")))
        .map(|(_, x, _)| &x["citation"])
        .collect();
    if !weekly {
        let rows:Vec<_>=plans.iter().map(|p|json!({"citation":p["citation"],"status":p["status"],"missing":p["missing"],"links":p["links"]})).collect();
        return json!({"rows":rows,"unconfirmed":unmatched,"partial":partial,"rule":"Compare only returned rows. Cite named cells and external references. Topic-only or unmatched requests require review, not proven omissions. Estimates and prior values are not current progress. Never infer completion from a closed issue."});
    }
    let mut selected = Vec::new();
    for i in 0..plans.len() {
        for group in &priorities {
            if let Some(index) = group.get(i) {
                if !selected.contains(index) {
                    selected.push(*index);
                }
            }
            if selected.len() >= 24 {
                break;
            }
        }
        if selected.len() >= 24 {
            break;
        }
    }
    let tasks: Vec<_> = selected.iter().map(|i| &plans[*i]).collect();
    let coverage_sheets: Vec<_> = sheets
        .into_iter()
        .map(|(s, (count, first, last))| json!({"sheet":s,"count":count,"first":first,"last":last}))
        .collect();
    let count = |field: &str| plans.iter().filter(|t| t[field].is_null()).count();
    let totals = json!({"analyzedRows":plans.len(),"parentRows":plans.iter().filter(|t|t["isParent"]==true).count(),"detailRows":tasks.len(),"allLinkedWorkbooksRead":full,
       "completedThisWeek":priorities[2].len(),"dueThisWeek":priorities[1].len(),"delayed":priorities[0].len(),"needsProgressCheck":priorities[4].len(),"linkedRows":priorities[3].len(),
       "missingOwner":count("owner"),"missingDue":count("due"),"missingProgress":count("actual"),"sheets":coverage_sheets,
       "note":"Counts include parent rows. Use these totals, not the selected examples. A blank actual is not a confirmed delay."});
    let issues: Vec<_>=refs.iter().filter(|(kind,_,_)|*kind=="gitlab").map(|(_,x,_)|{
        let mut hits=Vec::new();
        for task in &plans{
            if let Some(link)=list(&task["links"]).iter().find(|l|l["source"]=="gitlab"&&l["reference"]==x["citation"]){

                hits.push(json!({"wbs":task["id"],"parent":task["parent"]["id"],"citation":task["citation"],
                    "row":format!("{}!{}",task["sheet"].as_str().unwrap_or(""),task["row"]),
                    "by":link["match"],"reason":link["reason"]}));
            }
        }
        let best=["wbs_id","identifier","title","screen","feature","scope"].into_iter().find(|k|hits.iter().any(|h|h["by"]==*k)).unwrap_or("");
        hits.retain(|v|v["by"]==best);
        let mut out=json!({"citation":x["citation"],"status":issue_signals::status(best,hits.len())});
        if let Some(issue)=issues.get(x["citation"].as_str().unwrap_or("")){
            out["ids"]=json!(issue.ids.iter().take(10).collect::<Vec<_>>());
        }
        if hits.len()>5{hits.truncate(5);out["more"]=json!(true);}
        out["candidates"]=json!(hits);
        if !x["implementation"].is_null(){
            out["review"]=x["implementation"].clone();
            out["tracking"]=json!(if !full{"wbs_unverified"}else if out["status"]=="direct"{"linked"}else if out["status"]=="unmapped"&&x["implementation"]["implementation"]=="source_verified"{"wbs_link_missing"}else{"verify_mapping"});
        }
        out
    }).collect();
    let missing: Vec<_> = refs
        .iter()
        .filter(|(k, x, _)| {
            (*k == "gitlab" || *k == "mail" && x["request"] == true)
                && !matched.contains(x["citation"].as_str().unwrap_or(""))
        })
        .map(|(_, x, _)| &x["citation"])
        .collect();
    json!({"start":spec["start"],"end":spec["end"],"timeZone":"Asia/Seoul","coverage":totals,"issueMapping":issues,"tasks":tasks,
      "possibleOmissionRefs":if full{json!(missing)}else{json!([])},"unverifiedRefs":if full{json!([])}else{json!(missing)},"partial":partial})
}

fn clip(value: &Value, n: usize) -> String {
    let mut chars = value.as_str().unwrap_or("").chars();
    let mut text: String = chars.by_ref().take(n).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}
pub fn deliver(weekly: &mut Value, sources: &[Value]) -> Value {
    let mut refs: HashMap<String, usize> = HashMap::new();
    let mut books = vec![];
    let mut evidence = vec![];
    for s in sources {
        let mut items = vec![];
        for x in list(&s["items"]) {
            let key = x["citation"].as_str().unwrap_or("").to_owned();
            let next = refs.len() + 1;
            let number = *refs.entry(key).or_insert(next);
            let mut item = json!({"ref":number,"citation":x["citation"]});
            if s["source"] == "wbs" {
                if let Some(id) = x["id"].as_str() {
                    books.push((format!("id={id}"), number));
                }
            } else if s["source"] == "gitlab" && x["issue"].is_object() {
                let row: Value =
                    serde_json::from_str(x["text"].as_str().unwrap_or("")).unwrap_or(Value::Null);
                item["title"] = json!(clip(&row["title"], 100));
                item["state"] = row["state"].clone();
                for k in ["updated", "closed"] {
                    item[k] = json!(day_kst(&row[k]).map(|v| v.to_string()));
                }
                item["due"] = row["due"].clone();
                item["overdue"] = x["issue"]["overdue"].clone();
            } else {
                item["text"] = json!(clip(
                    &x["text"],
                    if s["source"] == "svn" { 220 } else { 650 }
                ));
                for k in ["request", "reply"] {
                    if let Some(v) = x.get(k) {
                        item[k] = v.clone();
                    }
                }
            }
            items.push(item);
        }
        evidence.push(json!({"source":s["source"],"status":s["status"],"scope":s["scope"],"limited":s["limited"],"items":items}));
    }
    let number = |citation: &Value| refs.get(citation.as_str()?).copied();
    let book = |citation: &Value| {
        books
            .iter()
            .find(|(suffix, _)| citation.as_str().unwrap_or("").ends_with(suffix.as_str()))
            .map(|(_, n)| json!(n))
            .unwrap_or_else(|| citation.clone())
    };
    for key in ["possibleOmissionRefs", "unverifiedRefs"] {
        weekly[key] = json!(list(&weekly[key])
            .iter()
            .filter_map(number)
            .collect::<Vec<_>>());
    }
    for issue in weekly["issueMapping"].as_array_mut().unwrap() {
        issue["ref"] = json!(number(&issue["citation"]));
        issue.as_object_mut().unwrap().remove("citation");
        for hit in issue["candidates"].as_array_mut().unwrap() {
            hit["book"] = book(&hit["citation"]);
            hit.as_object_mut().unwrap().remove("citation");
        }
    }
    for task in weekly["tasks"].as_array_mut().unwrap() {
        let cell = |k: &str| {
            task["cells"][k]
                .as_str()
                .and_then(|v| v.rsplit('!').next())
                .map(str::to_owned)
        };
        let mut detail = json!({"book":book(&task["citation"]),"sheet":task["sheet"],"row":task["row"],"id":task["id"],"name":clip(&task["name"],90),
          "owner":task["owner"],"due":task["due"],"done":task["done"],"actual":task["actual"],"planned":task["planned"],"status":task["status"],
          "cells":{"due":cell("due"),"done":cell("done"),"actual":cell("progress")}});
        let links: Vec<_> = list(&task["links"])
            .iter()
            .filter_map(|x| number(&x["reference"]))
            .collect();
        if !links.is_empty() {
            detail["links"] = json!(links);
        }
        *task = detail;
    }
    let evidence = Value::Array(evidence);
    let mut size = evidence.to_string().encode_utf16().count()
        + weekly.to_string().encode_utf16().count()
        + 22;
    let rows = weekly["tasks"].as_array_mut().unwrap();
    while rows.len() > 3 && size > 10500 {
        size = size.saturating_sub(rows.pop().unwrap().to_string().encode_utf16().count());
    }
    let count = rows.len();
    weekly["coverage"]["detailRows"] = json!(count);
    evidence
}

#[test]
fn weekly_delivery_references_workbook_and_issue() {
    let week = json!({"start":"2026-12-26","end":"2027-01-01"});
    let plans = vec![
        json!({"sheet":"WBS","row":4,"id":"AB-42","name":"권한 관리 화면","cells":{"progress":"WBS!D4"},"citation":"WBS!4 id=book"}),
    ];
    let sources = vec![
        json!({"source":"wbs","status":"ok","limited":false,"items":[{"id":"book","citation":"v1 id=book"}]}),
        json!({"source":"gitlab","status":"ok","limited":false,"items":[{"citation":"project/42","text":"권한 관리 화면"}]}),
    ];
    let mut report = summarize(&week, plans, &sources, true);
    let evidence = deliver(&mut report, &sources);
    assert_eq!(report["issueMapping"][0]["status"], "direct");
    assert_eq!(report["tasks"][0]["book"], 1);
    assert_eq!(report["tasks"][0]["cells"]["actual"], "D4");
    assert_eq!(
        report["tasks"][0]["links"][0],
        evidence[1]["items"][0]["ref"]
    );
}

#[test]
fn weekly_mapping_prioritizes_ids_and_distinguishes_cues() {
    let w = json!({"start":"2026-12-21","end":"2026-12-27"});
    let rows = json!([
        {"sheet":"공정계획","row":1,"cells":{"A":"WBS","B":"작업명","C":"화면 ID","D":"계획 완료","E":"완료·확인 기준","F":"요구사항 번호"}},
        {"sheet":"공정계획","row":2,"cells":{"A":"4","B":"구현","D":"2026-12-30"}},
        {"sheet":"공정계획","row":3,"cells":{"A":"4.4","B":"교육 전후 진단","C":"CMP-012","F":"SFR-공통-017-02","D":"2026-12-21"}},
        {"sheet":"공정계획","row":4,"cells":{"A":"4.5","B":"결과 처리","C":"CMP-012","E":"진단 결과 조회","D":"2026-12-22"}}]);
    let mut plans = tasks(list(&rows), &w, true).unwrap();
    for p in &mut plans {
        p["citation"] = json!(format!("w!{}", p["row"]));
    }
    let items: Vec<_> = [
        "WBS 4.4",
        "WBS 4.5.1",
        "CMP-012",
        "진단결과 팝업",
        "무관한 요청",
        "SFR-공통-017-02",
        "WBS 4",
    ]
    .iter()
    .enumerate()
    .map(|(i, title)| json!({"text":title,"citation":format!("issue/{i}")}))
    .collect();
    let sources = vec![
        json!({"source":"gitlab","status":"ok","limited":false,"items":items}),
        json!({"source":"wbs","status":"ok","limited":false,"items":[]}),
    ];
    let mut report = summarize(&w, plans, &sources, true);
    deliver(&mut report, &sources);
    let statuses: Vec<_> = list(&report["issueMapping"])
        .iter()
        .map(|x| x["status"].as_str().unwrap())
        .collect();
    assert_eq!(
        statuses,
        [
            "direct",
            "broader_scope",
            "ambiguous",
            "similar_function",
            "unmapped",
            "direct",
            "broader_scope"
        ]
    );
    assert_eq!(report["possibleOmissionRefs"], json!([5]));
    assert_eq!(report["issueMapping"][3]["candidates"][0]["parent"], "4");
    assert_eq!(report["coverage"]["parentRows"], 1);
}
