//! Only follow identities returned by the selected project. Never fetch MR URLs.
use super::*;
use unicode_normalization::UnicodeNormalization;
const MAX: u64 = 9_007_199_254_740_991;
fn positive(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| (1..=MAX).contains(n))
}
pub fn numbers(args: &Value, key: &str, limit: usize) -> Result<Vec<u64>> {
    let Some(v) = args.get(key) else {
        return Ok(vec![]);
    };
    let mut seen = HashSet::new();
    let mut out = vec![];
    for raw in v.as_array().filter(|v| v.len() <= limit).ok_or_else(bad)? {
        let id = positive(raw).ok_or_else(bad)?;
        if seen.insert(id) {
            out.push(id);
        }
    }
    Ok(out)
}
pub fn failure(stage: &str) -> Value {
    json!({"stage":stage,"state":"lookup_failed","reason":"request_failed"})
}
fn belongs(p: &Project, row: &Value) -> bool {
    row["project_id"] == p.id
        || row["project_id"]
            .as_str()
            .is_some_and(|id| id == p.id.to_string())
}
fn relates(body: &str, id: u64) -> bool {
    let mut words = body.split_whitespace();
    let mut last = "";
    for word in &mut words {
        if matches!(
            last.to_ascii_lowercase().as_str(),
            "close" | "closes" | "fixes" | "resolve" | "resolves"
        ) && word.strip_prefix('#').is_some_and(|v| {
            v.chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>()
                == id.to_string()
        }) {
            return true;
        }
        last = word;
    }
    false
}
async fn verified(p: &Project, app: &Server, mr: &Value) -> Value {
    let sha = mr["sha"].as_str().unwrap_or_default();
    if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return json!({"stage":"merge_request","state":"lookup_failed","reason":"missing_commit_identity"});
    }
    let same = |r: &Value| belongs(p, r) && r["sha"] == sha;
    let head = &mr["head_pipeline"];
    let row = if same(head) && positive(&head["id"]).is_some() {
        head.clone()
    } else {
        let Ok((v, next)) = p
            .get(
                app,
                "pipelines",
                &[
                    ("sha", sha.into()),
                    ("per_page", "20".into()),
                    ("order_by", "id".into()),
                    ("sort", "desc".into()),
                ],
            )
            .await
        else {
            let mut err = failure("pipeline_list");
            err["sha"] = json!(sha);
            return err;
        };
        let Some(rows) = v.as_array() else {
            return json!({"stage":"pipeline_list","state":"lookup_failed","reason":"invalid_list"});
        };
        let Some(row) = rows.iter().find(|r| same(r)) else {
            if rows.is_empty() && next.is_none() && head["id"].is_null() {
                return json!({"stage":"pipeline_list","state":"pipeline_not_found","reason":"no_visible_pipeline_for_sha","sha":sha});
            }
            return json!({"stage":"pipeline_list","state":"lookup_failed","reason":"identity_mismatch","sha":sha});
        };
        row.clone()
    };
    let Some(id) = positive(&row["id"]) else {
        return json!({"stage":"pipeline","state":"lookup_failed","reason":"invalid_pipeline_identity"});
    };
    report(p, app, id, &row)
        .await
        .unwrap_or_else(|_| failure("test_report"))
}
fn notes(description: &str) -> Value {
    let mut partial = vec![];
    let mut missing = vec![];
    let mut out = json!({"verifyReported":false,"reportedFailure":false});
    for line in description.lines() {
        let lower = line.to_lowercase();
        if lower.replace(' ', "").contains("verify:ok") {
            out["verifyReported"] = json!(true);
        }
        if out["testsReported"].is_null()
            && ["gradle test", "gradlew test", "tests run:", "test run:"]
                .iter()
                .any(|v| lower.contains(v))
            && lower.bytes().any(|c| c.is_ascii_digit())
        {
            out["testsReported"] = json!(cut(line, 0, 190));
            let words = lower
                .split([' ', ':', '=', '\t', ','])
                .filter(|x| !x.is_empty() && *x != "건")
                .collect::<Vec<_>>();
            let error = |word: &str| matches!(word, "실패" | "failures" | "failure" | "failed");
            let count = |word: &str| word.parse::<u64>().is_ok_and(|n| n > 0);
            out["reportedFailure"] = json!(words
                .windows(2)
                .any(|pair| error(pair[0]) && count(pair[1]) || count(pair[0]) && error(pair[1])));
        }
        if let Some(rest) = lower
            .strip_prefix('-')
            .and_then(|s| s.trim_start().strip_prefix("[ ]"))
        {
            if out["manualPending"].is_null()
                && ["manual check", "manual verification", "수동 검증"]
                    .iter()
                    .any(|s| rest.trim_start().starts_with(s))
            {
                out["manualPending"] = json!(cut(line, 0, 120));
            }
        }
        if let Some(row) = line.trim_start().strip_prefix('|') {
            let cells = row.split('|').map(str::trim).take(3).collect::<Vec<_>>();
            if cells.len() == 3 {
                match cells[1].to_lowercase().as_str() {
                    "일부" | "미확인" | "미검증" | "partial" | "not tested"
                        if partial.len() < 4 =>
                    {
                        partial.push(cut(&cells.join(" · "), 0, 220))
                    }
                    "미구현" | "not implemented" if missing.len() < 4 => {
                        missing.push(cut(cells[0], 0, 100))
                    }
                    _ => (),
                }
            }
        }
    }
    out["partial"] = json!(partial);
    out["missing"] = json!(missing);
    out
}
pub async fn inspect(p: &Project, app: &Server, id: u64, include: bool) -> Result<Value> {
    let issue = if include {
        let (row, _) = p.get(app, &format!("issues/{id}"), &[]).await?;
        if !belongs(p, &row) || row["iid"] != id {
            return Err(upstream());
        }
        row
    } else {
        Value::Null
    };
    let description = issue["description"].as_str().unwrap_or_default();
    let scoped =
        |v: &&Value| positive(&v["iid"]).is_some() && belongs(p, v) && v["state"] == "merged";
    let relation = p
        .get(
            app,
            &format!("issues/{id}/closed_by"),
            &[("per_page", "20".into())],
        )
        .await;
    let mut matches = relation
        .as_ref()
        .ok()
        .and_then(|(v, _)| v.as_array())
        .into_iter()
        .flatten()
        .filter(scoped)
        .cloned()
        .collect::<Vec<_>>();
    if matches.is_empty() {
        let (rows, _) = p
            .get(
                app,
                "merge_requests",
                &[
                    ("state", "merged".into()),
                    ("search", format!("#{id}")),
                    ("per_page", "20".into()),
                ],
            )
            .await?;
        matches = rows
            .as_array()
            .ok_or_else(upstream)?
            .iter()
            .filter(scoped)
            .filter(|r| relates(r["description"].as_str().unwrap_or_default(), id))
            .cloned()
            .collect();
    }
    matches.sort_by(|a, b| b["merged_at"].as_str().cmp(&a["merged_at"].as_str()));
    let Some(first) = matches.first() else {
        let mut out = json!({"reason":"no_verified_merge"});
        if relation.is_err() {
            out["ci"] = failure("merge_request");
        }
        if include {
            out["acceptance"] = acceptance(p, app, description, "", &Value::Null).await;
        }
        return Ok(out);
    };
    let iid = positive(&first["iid"]).ok_or_else(bad)?;
    let (mr, _) = p.get(app, &format!("merge_requests/{iid}"), &[]).await?;
    if !scoped(&&mr) || mr["iid"] != iid {
        return Err(upstream());
    }
    let text = mr["description"].as_str().unwrap_or_default();
    let ci = verified(p, app, &mr).await;
    let mut out = json!({"mr":{"iid":iid,"url":format!("{}/{}/-/merge_requests/{iid}",p.origin,p.path),"otherMerges":matches.len()-1},"reported":notes(text),"ci":ci});
    for (field, key) in [
        ("target_branch", "branch"),
        ("merged_at", "mergedAt"),
        ("sha", "sha"),
    ] {
        if let Some(s) = mr[field].as_str().filter(|s| {
            field != "sha"
                || ((40..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_hexdigit()))
        }) {
            out["mr"][key] = json!(s);
        }
    }
    if include {
        let mut result = acceptance(p, app, description, text, &ci).await;
        if let Some(rows) = result["criteria"].as_array_mut() {
            let _ = proof(p, app, &mr, rows).await;
        }
        out["acceptance"] = result;
    }
    Ok(out)
}

fn norm(s: &str) -> String {
    s.nfkc()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}
fn tag(s: &str) -> Option<String> {
    let id = s
        .trim_start()
        .trim_start_matches('[')
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .next()?
        .to_ascii_uppercase();
    let (prefix, num) = id.split_once(['-', '_'])?;
    (matches!(prefix, "AC" | "REQ" | "SFR")
        && num
            .split('-')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())))
    .then_some(id)
}
struct Criterion {
    title: String,
    status: String,
    note: String,
}
fn criteria(text: &str) -> Vec<Criterion> {
    let mut active = false;
    let mut code = false;
    let mut list = vec![];
    for line in text.lines().map(str::trim) {
        if line.starts_with("\x60\x60\x60") || line.starts_with("~~~") {
            code = !code;
            continue;
        }
        if code {
            continue;
        }
        if line.starts_with('#') {
            let title = line
                .trim_start_matches('#')
                .trim()
                .trim_start_matches(|c: char| c.is_ascii_digit() || matches!(c, '.' | ')'));
            active = matches!(
                norm(title).as_str(),
                "acceptancecriteria"
                    | "인수기준"
                    | "인수조건"
                    | "수용기준"
                    | "수용조건"
                    | "완료기준"
            );
            continue;
        }
        if !active {
            continue;
        }
        if let Some(row) = line.strip_prefix('|') {
            let mut cells = row.trim_end_matches('|').split('|').map(str::trim);
            let title = cells.next().unwrap_or_default();
            let status = cells.next().unwrap_or_default();
            if !status.is_empty()
                && !matches!(
                    norm(title).as_str(),
                    "" | "수용기준"
                        | "인수기준"
                        | "인수조건"
                        | "조건"
                        | "criteria"
                        | "criterion"
                        | "acceptancecriteria"
                )
            {
                list.push(Criterion {
                    title: title.into(),
                    status: status.into(),
                    note: cells.collect::<Vec<_>>().join(" | "),
                });
            }
        } else if let Some((key, rest)) = line.split_once(char::is_whitespace) {
            if matches!(key, "-" | "+" | "*")
                || (key.ends_with(['.', ')']) && key[..key.len() - 1].parse::<u64>().is_ok())
            {
                let mut value = rest.trim();
                if value.starts_with("[ ]") || value.starts_with("[x]") || value.starts_with("[X]")
                {
                    value = value[3..].trim();
                }
                if !value.is_empty() {
                    list.push(Criterion {
                        title: value.into(),
                        status: String::new(),
                        note: String::new(),
                    });
                }
            }
        }
    }
    list
}
async fn cases(p: &Project, app: &Server, ci: &Value) -> (Vec<(String, String)>, bool) {
    let mut rows = vec![];
    let Some(id) = positive(&ci["id"]).filter(|_| ci["state"] == "reported") else {
        return (rows, true);
    };
    for page in 1..=3 {
        let Ok((v, next)) = p
            .get(
                app,
                &format!("pipelines/{id}/test_report"),
                &[("page", page.to_string()), ("per_page", "10".into())],
            )
            .await
        else {
            return (rows, true);
        };
        let Some(suites) = v["test_suites"].as_array() else {
            return (rows, true);
        };
        for suite in suites {
            let Some(tests) = suite["test_cases"].as_array() else {
                return (rows, true);
            };
            for case in tests {
                if let (Some(n), Some(s)) = (case["name"].as_str(), case["status"].as_str()) {
                    if rows.len() >= 10000 {
                        return (rows, true);
                    }
                    rows.push((n.to_owned(), s.to_owned()));
                }
            }
        }
        if next.is_none() {
            break;
        }
    }
    let limited = ci["tests"]["count"] != rows.len();
    (rows, limited)
}
fn key(title: &str) -> String {
    tag(title).unwrap_or_else(|| norm(title))
}
fn clip(s: &str, n: usize) -> String {
    if s.encode_utf16().count() > n {
        format!("{}…", cut(s, 0, n))
    } else {
        s.to_string()
    }
}
async fn acceptance(p: &Project, app: &Server, issue: &str, mr: &str, ci: &Value) -> Value {
    let titles = criteria(issue);
    let table = criteria(mr);
    let (basis, list) = if !titles.is_empty() {
        ("issue", &titles)
    } else if !table.is_empty() {
        ("mr_only", &table)
    } else {
        ("no_criteria", &titles)
    };
    let (cases, limited) = if list.is_empty() {
        (vec![], true)
    } else {
        cases(p, app, ci).await
    };
    let mut out = vec![];
    for c in list.iter().take(16) {
        let k = key(&c.title);
        let mut relevant = table.iter().filter(|r| key(&r.title) == k);
        let first = relevant.next();
        let duplicate = k.is_empty()
            || relevant.next().is_some()
            || list.iter().filter(|r| key(&r.title) == k).count() > 1;
        let row = first.filter(|_| !duplicate);
        let (status, note) = row
            .map(|r| (r.status.as_str(), r.note.as_str()))
            .unwrap_or_default();
        let id = tag(&c.title);
        let matched = cases
            .iter()
            .filter(|(name, _)| {
                !duplicate
                    && match &id {
                        Some(id) => name
                            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
                            .any(|part| part.eq_ignore_ascii_case(id)),
                        None => k.chars().count() >= 8 && norm(name) == k,
                    }
            })
            .collect::<Vec<_>>();
        let ci_result = if matched
            .iter()
            .any(|(_, s)| matches!(s.as_str(), "failed" | "error"))
        {
            "failed"
        } else if matched.is_empty() {
            "unconfirmed"
        } else if matched.iter().any(|(_, s)| s != "success") {
            "incomplete"
        } else if limited {
            "partial"
        } else {
            "passed"
        };
        let text = note.to_lowercase();
        let contains = |items: &[&str]| items.iter().any(|v| text.contains(v));
        let manual = if (text.contains("수동") && text.contains("실패"))
            || (text.contains("manual") && text.contains("fail"))
        {
            "failed"
        } else if contains(&[
            "미확인",
            "미검증",
            "보지 않",
            "확인 필요",
            "경로만 확인",
            "가림(",
            "not tested",
            "pending",
        ]) {
            "pending"
        } else if contains(&["화면으로 확인", "chrome", "새로고침해", "manual pass"])
            || (contains(&["수동", "브라우저"]) && text.contains("확인"))
        {
            "reported"
        } else {
            "unconfirmed"
        };
        let label = status.to_lowercase();
        let decision = if ci_result == "failed"
            || manual == "failed"
            || matches!(
                label.as_str(),
                "미충족" | "실패" | "미구현" | "failed" | "not implemented"
            ) {
            "failed_or_gap"
        } else if manual == "pending"
            || ci_result == "incomplete"
            || matches!(label.as_str(), "일부" | "부분" | "partial")
        {
            "partial"
        } else if matches!(label.as_str(), "충족" | "통과" | "passed" | "met") && !note.is_empty()
        {
            "reported_met"
        } else {
            "unconfirmed"
        };
        let examples = matched
            .iter()
            .take(2)
            .map(|(n, s)| json!({"name":clip(n,100),"status":s}))
            .collect::<Vec<_>>();
        let mut v = json!({"title":clip(&c.title,195),"decision":decision,"source":[],"automation":{"ciResult":ci_result,"matched":matched.len(),"cases":examples,"scripts":[]},"manual":manual,"needsReview":decision!="reported_met"||ci_result!="passed"||manual!="reported"});
        if !note.is_empty() {
            v["note"] = json!(clip(note, 195));
        }
        if !status.is_empty() {
            v["mrStatus"] = json!(clip(status, 40));
        }
        out.push(v);
    }
    json!({"basis":basis,"total":list.len(),"truncated":list.len()>16,"caseCoverageLimited":limited,"criteria":out})
}
#[test]
fn binding_and_evidence() {
    assert!(relates("Fixes #42.", 42));
    assert!(!relates("Fixes #420", 42));
    assert_eq!(tag("[SFR-13-2] example").as_deref(), Some("SFR-13-2"));
    let rows =
        criteria("## 인수 기준\n- [ ] AC-1 데모\n~~~\n- [x] ignored\n~~~\n## 기타\n- excluded");
    assert_eq!(rows.len(), 1);
    assert_eq!(key(&rows[0].title), "AC-1");
    assert_eq!(notes("Tests run: 9 Failures: 2")["reportedFailure"], true);
}

fn safe(s: &str) -> bool {
    s.len() <= 512
        && s.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && !part
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\\' | '%' | '|'))
        })
}
fn signal(title: &str, line: &str, test: bool) -> Option<String> {
    let l = line.trim().to_lowercase();
    let q = title.to_lowercase();
    let mentions = |v: &[&str]| v.iter().any(|word| q.contains(word));
    let has = |v: &[&str]| v.iter().any(|word| l.contains(word));
    if test {
        if ["//", "/*", "*", "#"].iter().any(|x| l.starts_with(x))
            || !l
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|w| w.starts_with("assert") || matches!(w, "expect" | "verify" | "should"))
        {
            return None;
        }
        if mentions(&["다시 나오지", "새로고침", "재노출", "persist"]) {
            return (has(&["localstorage", "sessionstorage"])
                || (has(&["open(", "reload("]) && l.contains("hidden")))
            .then(|| "dismissal persistence".into());
        }
    }
    if let Some(id) = tag(title) {
        if l.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .any(|s| id.eq_ignore_ascii_case(s))
        {
            return Some(id);
        }
    }
    if title.chars().count() >= 8 && line.contains(title) {
        return Some("criterion text".into());
    }
    if let Some(literal) = title.split('\x60').nth(1).filter(|v| {
        (4..=80).contains(&v.len())
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && line.contains(v)
    }) {
        return Some(literal.into());
    }
    for (matches, basis) in [
        (
            mentions(&["동작 줄이기", "reduced motion", "reduced-motion"])
                && l.contains("prefers-reduced-motion"),
            "reduced motion",
        ),
        (
            mentions(&["다시 나오지", "새로고침", "재노출", "persist"])
                && has(&["localstorage", "sessionstorage", "closed", ".close()"]),
            "dismissal persistence",
        ),
        (
            mentions(&["대시보드형", "dashboard only"])
                && l.contains("templateid")
                && l.contains("dashboard"),
            "template gate",
        ),
        (
            mentions(&["본문 위치", "layout shift"])
                && has(&[
                    "position: absolute",
                    "position: fixed",
                    "position:absolute",
                    "position:fixed",
                ]),
            "positioning",
        ),
        (
            mentions(&["가로 넘침", "모바일", "overflow"])
                && (l.contains("overflow-x") || (l.contains("@media") && l.contains("max-width"))),
            "responsive layout",
        ),
        (
            mentions(&["빈 화면", "움직이", "애니메이션", "animation"])
                && has(&["-move.svg", "animation:", "@keyframes"]),
            "motion asset",
        ),
        (
            q.contains("404") && has(&["404", "notfoundpage"]),
            "404 handling",
        ),
        (
            mentions(&["안내 문구", "설명 문구"])
                && (l.contains("cg-say") || (l.contains("characterguide") && l.contains("text="))),
            "guide text",
        ),
    ] {
        if matches {
            return Some(basis.into());
        }
    }
    None
}
async fn proof(p: &Project, app: &Server, mr: &Value, rows: &mut [Value]) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let branch = mr["target_branch"]
        .as_str()
        .filter(|s| safe(s))
        .ok_or_else(bad)?;
    let iid = positive(&mr["iid"]).ok_or_else(bad)?;
    let (target, _) = p
        .get(app, &format!("repository/branches|{branch}"), &[])
        .await?;
    let head = target["commit"]["id"]
        .as_str()
        .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(bad)?;
    let (changes, _) = p
        .get(
            app,
            &format!("merge_requests/{iid}/diffs"),
            &[("per_page", "40".into())],
        )
        .await?;
    let mut selected = vec![];
    for change in changes.as_array().ok_or_else(bad)?.iter().take(40) {
        let (Some(path), Some(diff)) = (
            change["new_path"].as_str().filter(|s| safe(s)),
            change["diff"].as_str(),
        ) else {
            continue;
        };
        if change["deleted_file"] == true || diff.len() > 128 * 1024 {
            continue;
        }
        let lower = path.to_lowercase();
        let Some((stem, ext)) = lower.rsplit_once('.') else {
            continue;
        };
        if !matches!(
            ext,
            "js" | "ts"
                | "mjs"
                | "cjs"
                | "tsx"
                | "jsx"
                | "jsp"
                | "jspf"
                | "tag"
                | "java"
                | "css"
                | "vue"
                | "py"
                | "go"
                | "kt"
                | "html"
                | "scss"
                | "cs"
                | "php"
                | "rb"
                | "rs"
                | "svg"
        ) {
            continue;
        }
        let test = lower
            .split('/')
            .any(|s| matches!(s, "test" | "tests" | "spec" | "specs" | "__tests__"))
            || ["test", "spec", "regression"]
                .iter()
                .any(|s| stem.ends_with(s));
        let added: HashSet<_> = diff
            .lines()
            .filter(|s| !s.starts_with("++"))
            .filter_map(|l| l.strip_prefix('+'))
            .map(str::trim)
            .collect();
        let score = rows
            .iter()
            .filter(|r| {
                added.iter().any(|line| {
                    signal(r["title"].as_str().unwrap_or_default(), line, false).is_some()
                })
            })
            .count();
        if score > 0 || test {
            selected.push((test, score, path, added));
        }
    }
    selected.sort_by_key(|(test, score, _, _)| std::cmp::Reverse((*test, *score)));
    for (test, _, path, added) in selected.into_iter().take(8) {
        let Ok((file, _)) = p
            .get(
                app,
                &format!("repository/files|{path}"),
                &[("ref", head.into())],
            )
            .await
        else {
            continue;
        };
        if file["file_path"] != path || file["encoding"] != "base64" {
            continue;
        }
        let Ok(bytes) = STANDARD.decode(
            file["content"]
                .as_str()
                .unwrap_or_default()
                .replace(['\r', '\n'], ""),
        ) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let mut url = url::Url::parse(&format!("{}/{}/-/blob/{head}", p.origin, p.path))
            .map_err(|_| bad())?;
        url.path_segments_mut()
            .map_err(|_| bad())?
            .extend(path.split('/'));
        for row in rows.iter_mut() {
            let title = row["title"].as_str().unwrap_or_default().to_owned();
            let bucket = if test {
                &mut row["automation"]["scripts"]
            } else {
                &mut row["source"]
            };
            let items = bucket.as_array_mut().ok_or_else(bad)?;
            if items.len() >= 2 {
                continue;
            }
            for (n, line) in text.lines().take(20000).enumerate() {
                if !test && !added.contains(line.trim()) {
                    continue;
                }
                if let Some(basis) = signal(&title, line, test) {
                    items.push(json!({"url":format!("{url}#L{}",n+1),"basis":basis}));
                    break;
                }
            }
        }
    }
    Ok(())
}
