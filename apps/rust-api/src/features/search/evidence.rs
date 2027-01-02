//! Bind every literal excerpt to one file revision and passage. Never treat a
//! heading or a question as proof of a value.
use crate::*;
use cloud_auth::bad;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub type Fields = Vec<Vec<String>>;
pub fn fields(input: &Value) -> Result<Fields> {
    let Some(values) = input.get("fields") else {
        return Ok(vec![]);
    };
    let mut out = vec![];
    for field in values.as_array().filter(|a| a.len() <= 8).ok_or_else(bad)? {
        if field
            .as_object()
            .is_none_or(|m| m.keys().any(|s| s != "label" && s != "aliases"))
        {
            return Err(bad());
        }
        let mut names = vec![];
        let aliases = match field.get("aliases") {
            Some(v) => v
                .as_array()
                .filter(|v| v.len() <= 4)
                .ok_or_else(bad)?
                .as_slice(),
            None => &[],
        };
        for v in std::iter::once(&field["label"]).chain(aliases) {
            let s = v
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 60)
                .ok_or_else(bad)?;
            names.push(s.to_string());
        }
        out.push(names);
    }
    Ok(out)
}
fn normalize(s: &str) -> String {
    s.nfc().flat_map(char::to_lowercase).collect()
}
fn position(line: &str, alias: &str) -> Option<usize> {
    let text = normalize(line);
    let term = normalize(alias);
    if term.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return text.match_indices(&term).find_map(|(n, _)| {
            let end = n + term.len();
            let bytes = text.as_bytes();
            ((n == 0 || !bytes[n - 1].is_ascii_alphanumeric())
                && (end == bytes.len() || !bytes[end].is_ascii_alphanumeric()))
            .then(|| text[..n].chars().count())
        });
    }
    if term.chars().all(|c| ('가'..='힣').contains(&c)) {
        let compact = text
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>();
        let idx = compact[..compact.find(&term)?].chars().count();
        return text
            .chars()
            .enumerate()
            .filter(|(_, c)| !c.is_whitespace())
            .nth(idx)
            .map(|(i, _)| i);
    }
    text.find(&term).map(|n| text[..n].chars().count())
}
fn excerpt(text: &str, names: &[String]) -> Option<(usize, Value)> {
    let mut best = None;
    let lines = text.split('\n').collect::<Vec<_>>();
    for (i, line) in lines.iter().enumerate() {
        let Some((alias, at)) = names
            .iter()
            .find_map(|s| position(line, s).map(|pos| (s, pos)))
        else {
            continue;
        };
        let context = lines[i.saturating_sub(1)..(i + 3).min(lines.len())].join("\n");
        let lower = context.to_lowercase();
        let qualifier = [
            "이상", "이하", "미만", "초과", "제외", "필수", "선택", "최소", "최대", "조건",
        ]
        .iter()
        .any(|x| context.contains(x))
            || lower
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|w| matches!(w, "must" | "unless" | "only"));
        let number = |s: &str| s.bytes().any(|b| b.is_ascii_digit());
        let score =
            3 * usize::from(number(line)) + usize::from(number(&context)) + usize::from(qualifier);
        if best.as_ref().is_some_and(|(prev, _)| *prev >= score) {
            continue;
        }
        let start = (at
            + if i > 0 {
                lines[i - 1].chars().count() + 1
            } else {
                0
            })
        .saturating_sub(55);
        let slice = context.chars().skip(start).take(260).collect::<String>();
        let clip = slice.trim();
        if position(clip, alias).is_none() {
            continue;
        }
        let mut evidence =
            json!({"excerpt":clip,"clipped":start>0||start+260<context.chars().count()});
        if clip.contains(line.trim()) {
            evidence["fieldLine"] = json!(line.trim());
        } else if let Some(sentence) = line
            .split_inclusive(['.', '!', '?', '。'])
            .map(str::trim)
            .find(|s| {
                s.ends_with(['.', '!', '?', '。'])
                    && s.chars().count() <= 260
                    && position(s, alias).is_some()
            })
        {
            evidence["fieldLine"] = json!(sentence);
            if !clip.contains(sentence) {
                evidence["excerpt"] = json!(sentence);
            }
        }
        if i > 0 && matches!(line.trim(), "보관" | "보존") {
            let prev = lines[i - 1].trim_end();
            if ["일", "주", "개월", "년"].iter().any(|unit| {
                prev.strip_suffix(unit)
                    .is_some_and(|s| s.trim_end().ends_with(|c: char| c.is_ascii_digit()))
            }) {
                let pair = format!("{}\n{}", lines[i - 1], line);
                if pair.chars().count() <= 260 {
                    if !clip.contains(&pair) {
                        evidence["excerpt"] = json!(pair);
                    }
                    evidence["fieldLine"] = json!(pair);
                }
            }
        }
        best = Some((score, evidence));
    }
    best
}
pub fn describe(result: &mut Value, fields: &Fields) {
    let Some(hits) = result["results"].as_array() else {
        return;
    };
    let mut docs = vec![];
    let mut seen = HashSet::new();
    for h in hits {
        if !seen.insert((h["fileId"].as_str(), h["revision"].as_i64())) {
            continue;
        }
        let indexes = hits
            .iter()
            .enumerate()
            .filter(|(_, v)| v["fileId"] == h["fileId"] && v["revision"] == h["revision"])
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        let mut doc = json!({"resultIndexes":indexes});
        for k in [
            "fileId",
            "name",
            "path",
            "revision",
            "storageId",
            "registeredAt",
        ] {
            if let Some(v) = h.get(k) {
                doc[k] = v.clone();
            }
        }
        let mut covered = vec![];
        let mut missing = vec![];
        let mut conditions = vec![];
        let mut quotes = vec![vec![None; fields.len()]; hits.len()];
        for (i, names) in fields.iter().enumerate() {
            let mut candidates = vec![];
            for &j in &indexes {
                let text = hits[j]["text"].as_str().unwrap_or("");
                if let Some((score, mut m)) = excerpt(text, names) {
                    m["resultIndex"] = json!(j);
                    m["fieldIndex"] = json!(i);
                    if let Some(line) = m["fieldLine"].as_str() {
                        let title =
                            normalize(line.trim_end_matches(|c: char| {
                                c.is_whitespace() || ":：.".contains(c)
                            }));
                        if !line.ends_with(['?', '？'])
                            && text.contains(line)
                            && !names.iter().any(|s| normalize(s) == title)
                            && hits[j]["previewUrl"].is_string()
                        {
                            quotes[j][i] = Some(line.to_string());
                        }
                    }
                    candidates.push((score, m));
                }
            }
            if candidates.is_empty() {
                missing.push(i);
            }
            candidates.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
            let mut unique = HashSet::new();
            covered.extend(
                candidates
                    .into_iter()
                    .map(|(_, m)| m)
                    .filter(|m| {
                        unique.insert(m["excerpt"].as_str().unwrap_or_default().to_string())
                    })
                    .take(2),
            );
        }
        if fields.len() > 1 {
            let mut ranked = indexes;
            ranked.sort_by_key(|&j| std::cmp::Reverse(quotes[j].iter().flatten().count()));
            for (i, names) in fields.iter().enumerate() {
                let mut v = json!({"fieldIndex":i,"label":names[0],"status":"unconfirmed"});
                if let Some(&j) = ranked.iter().find(|&&j| quotes[j][i].is_some()) {
                    v["status"] = json!("candidate");
                    v["quote"] = json!(quotes[j][i]);
                    v["resultIndex"] = json!(j);
                    v["previewUrl"] = hits[j]["previewUrl"].clone();
                }
                conditions.push(v);
            }
            doc["conditionEvidence"] = json!(conditions);
        }
        doc["fieldCoverage"] = json!(covered);
        doc["unmatchedFieldIndexes"] = json!(missing);
        docs.push(doc);
    }
    result["documents"] = json!(docs);
    result["requestedFields"] = json!(fields.iter().map(|f| &f[0]).collect::<Vec<_>>());
}
#[test]
fn literal_fields() {
    assert!(position("JavaScript", "Java").is_none());
    assert_eq!(position("파일 보 관 일", "보관일"), Some(3));
    let mut response = json!({"results":[{"fileId":"x","revision":1,"text":"Java 21 only","previewUrl":"first"},{"fileId":"x","revision":2,"text":"Java?","previewUrl":"second"}]});
    describe(
        &mut response,
        &vec![vec!["Java".into()], vec!["Python".into()]],
    );
    assert_eq!(
        response["documents"][0]["conditionEvidence"][0]["quote"],
        "Java 21 only"
    );
    assert_eq!(
        response["documents"][1]["conditionEvidence"][0]["status"],
        "unconfirmed"
    );
}

fn escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if r".*+?^$()[]{}|\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
fn title_key(s: &str) -> String {
    let mut v = normalize(s)
        .chars()
        .filter(|&c| !c.is_whitespace() && !"'’‘ʼ＇.:()/_–—-".contains(c))
        .collect::<String>();
    for (from, to) in [
        ("인공지능", "ai"),
        ("에이아이", "ai"),
        ("엔지니어링", "engineering"),
        ("엔지니어", "engineer"),
        ("핸드북", "handbook"),
        ("머신러닝", "machinelearning"),
        ("딥러닝", "deeplearning"),
        ("데이터베이스", "database"),
        ("아키텍처", "architecture"),
        ("engineering", "engineer"),
        ("engineers", "engineer"),
    ] {
        v = v.replace(from, to);
    }
    v
}
fn rule(input: &str) -> Result<Value> {
    let s = normalize(input.trim());
    if !(2..=60).contains(&s.encode_utf16().count()) {
        return Err(bad());
    }
    let date = s
        .trim_end_matches('일')
        .split(|c: char| c.is_whitespace() || "./-년월".contains(c))
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>();
    let date = if s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit()) {
        vec![&s[..4], &s[4..6], &s[6..]]
    } else {
        date
    };
    if date.len() == 3
        && date[0].len() == 4
        && date.iter().all(|s| s.bytes().all(|b| b.is_ascii_digit()))
    {
        let y = date[0].parse::<i32>().map_err(|_| bad())?;
        let m = date[1].parse::<u8>().map_err(|_| bad())?;
        let d = date[2].parse::<u8>().map_err(|_| bad())?;
        if !(1900..=2099).contains(&y)
            || time::Date::from_calendar_date(y, time::Month::try_from(m).map_err(|_| bad())?, d)
                .is_err()
        {
            return Err(bad());
        }
        let part = |n: u8| {
            if n < 10 {
                format!("0?{n}")
            } else {
                n.to_string()
            }
        };
        return Ok(
            json!({"pattern":format!(r"(^|[^0-9])({y}[./_년\s-]+{}[./_월\s-]+{}일?|{y}{m:02}{d:02}|{:02}{m:02}{d:02})([^0-9]|$)",part(m),part(d),y%100)}),
        );
    }
    let v = s
        .strip_prefix("ver")
        .or_else(|| s.strip_prefix('v'))
        .map(str::trim_start);
    let number = v.unwrap_or(&s);
    if (v.is_some() || number.contains('.'))
        && number
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        let prefix = if v.is_some() {
            r"v(?:er)?\s*"
        } else {
            r"(?:v(?:er)?\s*)?"
        };
        return Ok(
            json!({"pattern":format!(r"(^|[^a-z0-9.]){prefix}{}($|[^a-z0-9.\-+]|\.[a-z]+$)",escape(number))}),
        );
    }
    let numeric = s.bytes().any(|b| b.is_ascii_digit());
    let mut out = if s.is_ascii() {
        if !s.bytes().any(|b| b.is_ascii_alphanumeric()) {
            return Err(bad());
        }
        json!({"pattern":format!("(^|[^a-z0-9]){}([^a-z0-9]|$)",s.split_whitespace().map(escape).collect::<Vec<_>>().join(r"[\s_-]*"))})
    } else {
        let literal = s
            .chars()
            .filter(|c| !c.is_whitespace() && !".:()/_-".contains(*c))
            .collect::<String>();
        if numeric || literal.chars().count() < 2 {
            return Err(bad());
        }
        json!({"literal":literal})
    };
    let k = title_key(&s);
    if !numeric && k.chars().count() >= 2 {
        let words = s
            .split(|c: char| c.is_whitespace() || ".:()/_–—-".contains(c))
            .map(title_key)
            .filter(|w| !w.is_empty())
            .map(|w| escape(&w))
            .collect::<Vec<_>>();
        if words.is_empty() {
            return Err(bad());
        }
        out["wordPattern"] = json!(format!("(^|[^a-z0-9]){}([^a-z0-9]|$)", words.join(" ?")));
    }
    Ok(out)
}
pub async fn identity(a: &mut Actor, hint: &Value) -> Result<Value> {
    let required = hint.get("requiredTitle");
    let selector = if let Some(raw) = required {
        let title = raw.as_str().map(str::trim).ok_or_else(bad)?;
        if hint.get("filenameTerms").is_some()
            || !(3..=180).contains(&title.encode_utf16().count())
            || !title
                .chars()
                .any(|c| c.is_ascii_alphabetic() || ('가'..='힣').contains(&c))
        {
            return Err(bad());
        }
        let text = normalize(title).replace(['\'', '’', '‘', 'ʼ', '＇'], "");
        let words = text
            .strip_prefix("the ")
            .unwrap_or(&text)
            .split(|c: char| c.is_whitespace() || c == '_')
            .filter(|w| !w.is_empty())
            .map(escape)
            .collect::<Vec<_>>();
        json!({"index":0,"pattern":format!("^(the )?{}($| *:| +[–—-] | by |[.](pdf|epub|docx?|hwp[x]?|txt|pptx?|xlsx?|md)$)",words.join(" "))})
    } else {
        let terms = hint["filenameTerms"]
            .as_array()
            .filter(|ts| (2..=4).contains(&ts.len()))
            .ok_or_else(bad)?;
        let mut rules = vec![];
        let mut keys = vec![];
        for term in terms {
            let v = term.as_str().ok_or_else(bad)?;
            rules.push(rule(v)?);
            keys.push(title_key(v));
        }
        if keys.iter().collect::<HashSet<_>>().len() < 2 {
            return Err(bad());
        }
        json!({"index":0,"terms":rules,"phrase":keys.join("")})
    };
    sqlx::query("SET LOCAL statement_timeout='8s'")
        .execute(&mut *a.tx)
        .await?;
    let mut matches: Vec<Value> = sqlx::query_scalar(include_str!("sql/comparison-targets.sql"))
        .bind(a.space)
        .bind(json!([selector]))
        .bind(&a.digest)
        .bind(a.uid)
        .fetch_all(&mut *a.tx)
        .await?;
    for row in &mut matches {
        row.as_object_mut().ok_or_else(bad)?.remove("idx");
    }
    let (status, max) = match (required.is_some(), matches.len()) {
        (true, 0) => ("title_not_found", 3),
        (true, 1) => ("specified_title", 3),
        (true, _) => ("title_ambiguous", 3),
        (false, 0) => ("no_filename_match", 6),
        (false, 1) => ("unique_filename_match", 6),
        (false, _) => ("ambiguous_filename_match", 6),
    };
    let mut id = json!({"status":status});
    if matches.len() == 1 {
        id["fileId"] = matches[0]["fileId"].clone();
        id["expectedRevision"] = matches[0]["revision"].clone();
    } else {
        id["moreCandidates"] = json!(matches.len() > max);
    }
    matches.truncate(max);
    id["candidates"] = json!(matches);
    Ok(id)
}
#[test]
fn target_versions() {
    assert!(rule("2027-02-29").is_err());
    assert!(rule("2028-02-29").is_ok());
    assert!(rule("v1").unwrap_or_default()["pattern"]
        .as_str()
        .unwrap_or_default()
        .contains("1($|"));
    assert_eq!(title_key("AI 엔지니어링"), "aiengineer");
}
