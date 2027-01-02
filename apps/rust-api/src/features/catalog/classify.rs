//! Bounded document classification. Remote inference requires explicit reprocessing.
use crate::*;
use std::collections::{BTreeMap, HashSet};
use unicode_normalization::UnicodeNormalization;

fn norm(s: &str) -> String {
    s.nfc()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn has(text: &str, term: &str) -> bool {
    if term.is_empty() {
        return false;
    }
    if !term
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b" .-".contains(&c))
    {
        return text.contains(term);
    }
    text.match_indices(term).any(|(i, _)| {
        !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric())
            && !text[i + term.len()..].starts_with(|c: char| c.is_ascii_alphanumeric())
    })
}

fn derive(name: &str, samples: &[(i32, Value)], definitions: Vec<(String, Vec<String>)>) -> Value {
    let mut snippets = vec![];
    let mut seen = HashSet::new();
    let mut headings = String::new();
    let mut body = String::new();
    for (segment, part) in samples {
        let text = part["text"].as_str().unwrap_or("");
        headings.push_str(
            &part["chapterTitle"]
                .as_str()
                .unwrap_or_else(|| text.lines().next().unwrap_or(""))
                .chars()
                .take(300)
                .collect::<String>(),
        );
        headings.push('\n');
        body.extend(text.chars().take(6000));
        body.push('\n');
        let excerpt: String = text.trim_start().chars().take(120).collect();
        if snippets.len() < 3
            && excerpt.chars().count() >= 8
            && seen.insert(part["unit"].to_string() + ":" + &part["start"].to_string())
        {
            snippets.push(json!({"segment":segment,"offset":text.chars().take_while(|c|c.is_whitespace()).count(),"text":excerpt.trim_end(),"unit":part["unit"],"start":part["start"]}));
        }
    }
    let (title, head, text) = (norm(name), norm(&headings), norm(&body));
    let mut candidates = vec![];
    for (id, terms) in definitions {
        let mut strength = 0;
        let mut matched = vec![];
        for term in terms {
            let t = norm(&term);
            let score = if has(&title, &t) {
                4
            } else if has(&head, &t) {
                2
            } else if has(&text, &t) {
                1
            } else {
                0
            };
            if score > 0 {
                strength = strength.max(score);
                matched.push(term);
            }
        }
        if strength > 0 {
            candidates.push(((strength, matched.len()), id, matched));
        }
    }
    candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
    let kind = candidates
        .first()
        .filter(|x| candidates.get(1).is_none_or(|v| x.0 != v.0))
        .map(|x| x.1.as_str())
        .unwrap_or("unclassified");
    let mut freq = BTreeMap::new();
    for word in text.split(|c: char| !c.is_alphanumeric()) {
        if (2..=32).contains(&word.chars().count())
            && word.chars().any(char::is_alphabetic)
            && !matches!(
                word,
                "of" | "the"
                    | "and"
                    | "to"
                    | "in"
                    | "for"
                    | "is"
                    | "with"
                    | "및"
                    | "대한"
                    | "있는"
                    | "한다"
                    | "이를"
                    | "통해"
                    | "대한민국"
            )
        {
            *freq.entry(word).or_insert(0usize) += 1;
        }
    }
    let mut words: Vec<_> = freq.into_iter().filter(|(_, n)| *n > 1).collect();
    words.sort_by_key(|a| std::cmp::Reverse(a.1));
    let topics: Vec<_> = words
        .iter()
        .filter(|(w, n)| *n >= 3 && (has(&title, w) || has(&head, w)))
        .take(5)
        .map(|(s, _)| *s)
        .collect();
    let mut used = HashSet::new();
    let keywords: Vec<_> = candidates
        .iter()
        .flat_map(|v| v.2.iter().map(String::as_str))
        .chain(words.iter().map(|v| v.0))
        .filter(|s| used.insert(norm(s)))
        .take(12)
        .collect();
    let keys: Vec<_> = keywords.iter().map(|s| norm(s)).collect();
    json!({"type":kind,"topics":topics,"browseTopics":topics,"keywords":keywords,"keywordKeys":keys,"extracts":snippets,"coverage":"sampled"})
}

pub async fn next(app: &Server) -> Result<bool> {
    let mut tx = app.pool.begin().await?;
    let job:Option<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',a.artcl_idntfr,'requested',t.catalog_req_yn,'space',a.doc_space_idntfr,'manual',a.manual_doc_type,'name',a.artcl_nm,'rev',a.cn_ver_no,'segments',jsonb_array_length(t.src_sctn_list),'existing',CASE WHEN t.catalog_rev_no=a.cn_ver_no THEN t.catalog_json END,'key',a.s3_objt_key,'storage',a.storage_id,'size',a.file_sz,'sha',a.file_sha256)
        FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
        WHERE a.s3_objt_key IS NOT NULL AND a.del_grp_idntfr IS NULL AND t.prcs_stts_cd='ready'
        AND (t.catalog_req_yn OR (t.catalog_auto_yn AND t.catalog_rev_no IS NULL)) AND t.catalog_fail_rsn IS NULL
        ORDER BY t.catalog_req_yn,a.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED").fetch_optional(&mut *tx).await?;
    let Some(job) = job else {
        return Ok(false);
    };
    let id = records::id(&job["id"])?;
    let n = job["segments"].as_i64().unwrap_or(0) as i32;
    if n == 0 {
        sqlx::query("UPDATE doc_artcl_txt SET catalog_req_yn=false,catalog_fail_rsn='본문을 확인할 수 없습니다.' WHERE artcl_idntfr=$1").bind(id).execute(&mut *tx).await?;
    } else {
        let mut indices = vec![];
        for i in [0, n / 3, 2 * n / 3, 1, 2, n - 1] {
            if i < n && !indices.contains(&i) {
                indices.push(i);
            }
        }
        let samples:Vec<(i32,Value)>=sqlx::query_as("SELECT i,src_sctn_list->i FROM doc_artcl_txt,unnest($2::integer[]) AS i WHERE artcl_idntfr=$1 ORDER BY array_position($2::integer[],i)").bind(id).bind(indices).fetch_all(&mut *tx).await?;
        let defs=sqlx::query_as("SELECT doc_type_cd,clsfc_term_list FROM doc_type_def WHERE use_yn AND doc_type_cd<>'unclassified' ORDER BY doc_type_nm,doc_type_cd").fetch_all(&mut *tx).await?;
        let name = job["name"].as_str().unwrap_or("");
        let mut result = derive(name, &samples, defs);
        topics::enrich(app, &mut tx, &job, &mut result).await?;
        for field in ["bibliography", "isbnParserVersion", "embeddedBibliography"] {
            if let Some(value) = job["existing"].get(field) {
                result[field] = value.clone();
            }
        }
        let ext = format!(
            ".{}",
            name.rsplit('.').next().unwrap_or("").to_ascii_lowercase()
        );
        if matches!(ext.as_str(), ".epub" | ".pdf") {
            if let Some(meta) = samples
                .first()
                .map(|(_, p)| &p["epubMetadata"])
                .filter(|v| v.is_object())
            {
                result["embeddedBibliography"] = meta.clone();
            }
            if job["requested"] == true
                && (result.get("embeddedBibliography").is_none()
                    || ext == ".epub" && result["isbnParserVersion"] != 2)
            {
                let original = extraction::original(
                    app,
                    job["storage"].as_i64().ok_or_else(cloud_auth::bad)? as i32,
                    records::id(&job["key"])?,
                    job["size"].as_i64(),
                    job["sha"].as_str(),
                )
                .await;
                if let Ok(file) = original {
                    if let Ok(data) = extraction::decode(file, ext.clone(), "--bibliography").await
                    {
                        result["isbnParserVersion"] = json!(2);
                        if data["bibliography"].is_object() {
                            result["embeddedBibliography"] = data["bibliography"].clone();
                        }
                    }
                }
            }
            isbn::update(app, &mut tx, &job, &mut result, &ext[1..]).await?;
        }
        sqlx::query("UPDATE doc_artcl_txt t SET catalog_json=$2,catalog_rev_no=a.cn_ver_no,catalog_req_yn=false,catalog_fail_rsn=NULL FROM doc_artcl a WHERE t.artcl_idntfr=$1 AND t.artcl_idntfr=a.artcl_idntfr AND a.cn_ver_no=$3 AND a.del_grp_idntfr IS NULL")
            .bind(id).bind(result).bind(job["rev"].as_i64().ok_or_else(cloud_auth::bad)? as i32).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(true)
}

#[test]
fn title_priority_and_ambiguity() {
    assert!(!has("email", "ai"));
    let types = || {
        vec![
            ("plan".to_owned(), vec!["계획".to_owned()]),
            ("report".to_owned(), vec!["보고".to_owned()]),
        ]
    };
    let rows = vec![(
        7,
        json!({"unit":"page","start":2,"text":"   주간 보고 내용을 살펴봅니다."}),
    )];
    let data = derive("계획.pdf", &rows, types());
    assert_eq!(data["type"], "plan");
    assert_eq!(data["extracts"][0]["offset"], 3);
    assert_eq!(
        derive("계획 보고.pdf", &rows, types())["type"],
        "unclassified"
    );
}
