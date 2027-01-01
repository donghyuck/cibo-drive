//! Enrich a single unambiguous edition only. Never transmit titles or document text.
use super::*;
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

const NL: &str = "국립중앙도서관";
const OPEN: &str = "Open Library";
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn clean(s: &str) -> Option<String> {
    let value = s
        .nfc()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!value.is_empty()).then_some(value)
}
fn key(s: &str) -> String {
    s.nfc()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase()
}
fn sep(c: char) -> bool {
    c.is_whitespace() || "‐‑‒–—−-".contains(c)
}
fn normalize(raw: &str) -> Option<String> {
    let upper = raw.trim().to_ascii_uppercase();
    let value = [
        "URN:ISBN:",
        "ISBN-13",
        "ISBN-10",
        "ISBN 13:",
        "ISBN 10:",
        "EISBN",
        "ISBN",
    ]
    .into_iter()
    .find_map(|p| upper.strip_prefix(p))
    .unwrap_or(&upper);
    let s = value
        .trim_start_matches([' ', ':', '：'])
        .chars()
        .filter(|c| !sep(*c))
        .collect::<String>();
    let check = |s: &str| {
        (10 - s
            .bytes()
            .enumerate()
            .map(|(i, n)| u32::from(n - b'0') * (1 + 2 * (i as u32 % 2)))
            .sum::<u32>()
            % 10)
            % 10
    };
    if s.len() == 13
        && s.bytes().all(|n| n.is_ascii_digit())
        && (s.starts_with("978") || s.starts_with("979"))
        && check(&s) == 0
    {
        return Some(s);
    }
    if s.len() != 10
        || !s.is_ascii()
        || !s[..9].bytes().all(|n| n.is_ascii_digit())
        || !(s.ends_with('X') || s.as_bytes()[9].is_ascii_digit())
    {
        return None;
    }
    if s.bytes()
        .enumerate()
        .map(|(i, n)| {
            if n == b'X' {
                10
            } else {
                (10 - i) * usize::from(n - b'0')
            }
        })
        .sum::<usize>()
        % 11
        != 0
    {
        return None;
    }
    let prefix = format!("978{}", &s[..9]);
    Some(format!("{prefix}{}", check(&prefix)))
}

fn extract(parts: &[(i32, Value)], meta: &Value, format: &str) -> Value {
    let mut strong = BTreeSet::new();
    let mut weak = BTreeSet::new();
    let mut excluded = BTreeSet::new();
    let mut supported = BTreeSet::new();
    let mut observations = vec![];
    let mut fields = json!({"title":null,"author":null,"publisher":null});
    for (i, p) in parts {
        if *i < 12 {
            for (field, label) in [("title", "documentTitle"), ("author", "author")] {
                if fields[field].is_null() {
                    fields[field] = json!(clean(text(&p[label])));
                }
            }
        }
        let body = text(&p["text"]);
        let heading = text(&p["chapterTitle"]).to_lowercase();
        let reference = ["참고문헌", "참고 자료", "references", "bibliography"]
            .iter()
            .any(|w| heading.starts_with(w));
        let field = |labels: &[&str]| {
            body.lines().find_map(|line| {
                labels.iter().find_map(|label| {
                    let tail = line.trim().strip_prefix(label)?;
                    if !tail.starts_with([' ', '\t', '│', ':', '：']) {
                        return None;
                    }
                    clean(
                        &tail
                            .trim_start_matches([' ', '\t', '│', ':', '：'])
                            .chars()
                            .take(120)
                            .collect::<String>(),
                    )
                })
            })
        };
        let author = field(&["지은이", "저자", "author", "Author"]);
        let publisher = field(&[
            "펴낸곳",
            "펴낸 곳",
            "출판사",
            "발행처",
            "Publisher",
            "Published by",
        ]);
        let dated = field(&["전자책 발행", "초판", "펴낸날", "발행일", "Copyright"]);
        let imprint = !reference
            && (["판권", "저작권", "copyright", "imprint"]
                .iter()
                .any(|w| heading.starts_with(w))
                || [author.is_some(), publisher.is_some(), dated.is_some()]
                    .iter()
                    .filter(|v| **v)
                    .count()
                    >= 2);
        if imprint && body.to_ascii_lowercase().contains("isbn") {
            if author.is_some() {
                fields["author"] = json!(author);
            }
            if publisher.is_some() {
                fields["publisher"] = json!(publisher);
            }
            if let Some(t) = field(&["옮긴이", "역자"]) {
                fields["translator"] = json!(t);
            }
        }
        let mut pos = 0;
        for line in body.split_inclusive('\n') {
            let offset = pos;
            pos += line.chars().count();
            let lower = line.to_ascii_lowercase();
            let marker = lower.find("isbn");
            let mut number = marker.map_or(lower.trim(), |n| lower[n + 4..].trim_start());
            if marker.is_some() {
                for prefix in ["-10", "-13", "13:", "10:"] {
                    if let Some(tail) = number.strip_prefix(prefix) {
                        number = tail;
                        break;
                    }
                }
            }
            number = number.trim_start_matches([' ', ':', '：', '\t']);
            let raw = number
                .chars()
                .take(64)
                .take_while(|c| sep(*c) || c.is_ascii_digit() || *c == 'x')
                .collect::<String>();
            let trimmed = raw.trim_end();
            let Some(id) = normalize(trimmed).or_else(|| {
                let (head, addon) = trimmed.rsplit_once(' ')?;
                if addon.len() == 5 && addon.bytes().all(|b| b.is_ascii_digit()) {
                    normalize(head)
                } else {
                    None
                }
            }) else {
                continue;
            };
            if marker.is_none() && lower.trim() != trimmed && !imprint {
                continue;
            }
            let role =
                if reference || lower.contains("참고문헌") || lower.trim_start().starts_with('[')
                {
                    "reference"
                } else if lower.contains("원서")
                    || lower.contains("원저")
                    || lower.contains("translation of")
                {
                    "original"
                } else if lower.contains("종이책")
                    || lower.contains("print")
                    || lower.contains("인쇄본")
                {
                    "print"
                } else if lower.contains("epub") {
                    "epub"
                } else if lower.contains("pdf") {
                    "pdf"
                } else if lower.contains("전자책")
                    || lower.contains("eisbn")
                    || lower.contains("전자북")
                {
                    "electronic"
                } else {
                    "unspecified"
                };
            let evidence = json!({"segment":i,"offset":offset,"unit":p["unit"],"start":p["start"],"text":line.trim_end().chars().take(240).collect::<String>()});
            if observations.len() < 64 {
                observations.push(json!({"isbn":id,"role":role,"evidence":evidence}));
            }
            if matches!(role, "reference" | "original" | "print")
                || matches!(role, "epub" | "pdf") && role != format
            {
                excluded.insert(id);
            } else if imprint || marker.is_none() {
                if imprint && (role == format || role == "electronic" && format == "epub") {
                    supported.insert(id.clone());
                }
                strong.insert(id);
            } else {
                weak.insert(id);
            }
        }
    }
    let ids = |k: &str| {
        list(&meta[k])
            .iter()
            .filter_map(|v| normalize(text(v)))
            .filter(|v| !excluded.contains(v))
            .collect::<BTreeSet<_>>()
    };
    let explicit = ids("isbns");
    let generic = ids("isbnCandidates");
    let conflict = format == "epub"
        && explicit.iter().any(|id| {
            !strong.is_empty()
                && (!strong.contains(id) || strong.len() > 1 && !supported.contains(id))
        });
    if format == "epub" {
        supported.extend(explicit.iter().cloned());
    }
    if strong.is_empty() && explicit.is_empty() && generic.is_empty() {
        strong = weak;
    }
    strong.extend(explicit);
    strong.extend(generic);
    strong.retain(|id| !excluded.contains(id));
    let isbn = supported
        .first()
        .filter(|id| !conflict && supported.len() == 1 && !excluded.contains(*id));
    let evidence = isbn
        .and_then(|id| {
            observations.iter().find(|v| {
                text(&v["isbn"]) == id && matches!(text(&v["role"]), "pdf" | "epub" | "electronic")
            })
        })
        .map(|v| &v["evidence"]);
    fields["isbn"] = json!(isbn);
    fields["isbnSource"] = json!(isbn.map(|_| if evidence.is_some() {
        "imprint"
    } else {
        "epubMetadata"
    }));
    fields["evidence"] = json!(evidence);
    fields["candidates"] = json!(strong);
    if !observations.is_empty() {
        fields["isbnObservations"] = json!(observations);
    }
    if fields["publisher"].is_null() {
        fields["publisher"] = json!(clean(text(&meta["publisher"])));
    }
    let title = text(&fields["title"]).to_lowercase();
    if title.starts_with("untitled") || title.starts_with("#<") || title.ends_with(".pdf") {
        fields["title"] = Value::Null;
    }
    fields
}

fn record(provider: &str, id: &str, raw: &Value) -> Option<Value> {
    let subjects = |items: Vec<&str>| {
        items
            .into_iter()
            .map(str::trim)
            .filter(|s| {
                (2..=48).contains(&s.chars().count())
                    && (provider != NL || !s.bytes().all(|b| b.is_ascii_digit()))
            })
            .take(16)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    if provider == NL {
        let row = list(&raw["docs"])
            .iter()
            .find(|r| normalize(text(&r["EA_ISBN"])).as_deref() == Some(id))?;
        let title = clean(text(&row["TITLE"]))?;
        let flags = match text(&row["EBOOK_YN"]) {
            "Y" => "전자책",
            "N" => "종이책",
            _ => "",
        };
        let format = clean(&[flags, text(&row["FORM"]), text(&row["FORM_DETAIL"])].join(" "));
        let mut book = json!({"provider":provider,"isbn":id,"title":title,"author":clean(text(&row["AUTHOR"])),"publisher":clean(text(&row["PUBLISHER"])),"subjects":subjects(text(&row["SUBJECT"]).split([';',',','|']).collect()),"url":format!("https://www.nl.go.kr/seoji/contents/S80100000000.do?schType=simple&schStr={id}")});
        if let Some(f) = format {
            book["format"] = json!(f);
        }
        if let Some(k) = clean(text(&row["KDC"])) {
            book["kdc"] = json!(k);
        }
        return Some(book);
    }
    let row = &raw[format!("ISBN:{id}")];
    if !["isbn_10", "isbn_13"].iter().any(|k| {
        list(&row["identifiers"][*k])
            .iter()
            .any(|v| normalize(text(v)).as_deref() == Some(id))
    }) {
        return None;
    }
    let title = clean(text(&row["title"]))?;
    let names = |k: &str| {
        list(&row[k])
            .iter()
            .map(|v| text(&v["name"]))
            .collect::<Vec<_>>()
    };
    Some(
        json!({"provider":provider,"isbn":id,"title":title,"author":clean(&names("authors").join(", ")),"publisher":clean(text(&row["publishers"][0]["name"])),"subjects":subjects(names("subjects")),"url":format!("https://openlibrary.org/isbn/{id}")}),
    )
}

async fn request(app: &Server, provider: &str, id: &str, token: &str) -> Option<Value> {
    if env::var_os("CIBO_FIXTURE").is_some() || normalize(id).as_deref() != Some(id) {
        return None;
    }
    let req = if provider == NL {
        app.http
            .get("https://www.nl.go.kr/seoji/SearchApi.do")
            .query(&[
                ("cert_key", token),
                ("isbn", id),
                ("result_style", "json"),
                ("page_no", "1"),
                ("page_size", "5"),
            ])
    } else {
        app.http.get("https://openlibrary.org/api/books").query(&[
            ("bibkeys", format!("ISBN:{id}").as_str()),
            ("format", "json"),
            ("jscmd", "data"),
        ])
    };
    let mut r = req
        .timeout(Duration::from_millis(3500))
        .header("user-agent", "CiboDrive ISBN enrichment/1.0")
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let mut body: Vec<u8> = vec![];
    while let Some(chunk) = r.chunk().await.ok()? {
        if body.len() + chunk.len() > 1048576 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

async fn lookup(app: &Server, tx: &mut Tx, id: &str) -> Result<Option<Value>> {
    let token = env::var("CIBO_NL_ISBN_KEY").unwrap_or_default();
    for provider in [NL, OPEN] {
        if provider == NL && token.is_empty() {
            continue;
        }
        let cached:Option<Option<Value>>=sqlx::query_scalar("SELECT record FROM catalog_isbn_lookup WHERE provider=$1 AND isbn=$2 AND expires_at>now()").bind(provider).bind(id).fetch_optional(&mut **tx).await?;
        if let Some(v) = cached {
            if v.is_some() {
                return Ok(v);
            }
            continue;
        }
        let Some(raw) = request(app, provider, id, &token).await else {
            continue;
        };
        let book = record(provider, id, &raw);
        sqlx::query("INSERT INTO catalog_isbn_lookup(provider,isbn,record,expires_at) VALUES($1,$2,$3,now()+CASE WHEN $3::jsonb IS NULL THEN interval '1 day' ELSE interval '30 days' END) ON CONFLICT(provider,isbn) DO UPDATE SET record=excluded.record,expires_at=excluded.expires_at")
            .bind(provider).bind(id).bind(&book).execute(&mut **tx).await?;
        if book.is_some() {
            return Ok(book);
        }
    }
    Ok(None)
}

fn merge(info: &mut Value, book: Value, filename: &str, format: &str) {
    let title = key(info["title"].as_str().unwrap_or(filename));
    let other = key(text(&book["title"]));
    let author = key(text(&info["author"]));
    let writer = key(text(&book["author"]));
    if other.is_empty()
        || !title.is_empty()
            && title != other
            && !(title.chars().count().min(other.chars().count()) >= 5
                && (other.starts_with(&title) || title.starts_with(&other)))
    {
        return;
    }
    if !author.contains(&writer) && !writer.contains(&author) {
        return;
    }
    let paired = !title.is_empty() && !author.is_empty() && !writer.is_empty();
    let desc = text(&book["format"]).to_lowercase();
    let wrong = if format == "epub" { "pdf" } else { "epub" };
    let incompatible = ["종이책", "paperback", "hardcover", "오디오북", wrong]
        .iter()
        .any(|w| desc.contains(w));
    let digital = ["전자책", "epub", "pdf"].iter().any(|w| desc.contains(w));
    if incompatible || info["isbn"].is_null() && !(paired && digital) {
        if paired {
            info["relatedEdition"] =
                json!({"provider":book["provider"],"url":book["url"],"isbn":book["isbn"]});
        }
        return;
    }
    info["titleAliases"] = if book["title"] == info["title"] {
        json!([])
    } else {
        json!([book["title"]])
    };
    if info["publisher"].is_null() && !book["publisher"].is_null() {
        info["publisherSource"] = json!({"provider":book["provider"],"url":book["url"]});
    }
    if info["isbn"].is_null() {
        info["isbnSource"] = json!("external");
    }
    for k in ["isbn", "author", "publisher", "title"] {
        if info[k].is_null() {
            info[k] = book[k].clone();
        }
    }
    info["external"] = book;
}

pub async fn update(
    app: &Server,
    tx: &mut Tx,
    job: &Value,
    result: &mut Value,
    format: &str,
) -> Result<()> {
    let parts:Vec<(i32,Value)>=sqlx::query_as("SELECT (n-1)::int,part FROM doc_artcl_txt t CROSS JOIN LATERAL jsonb_array_elements(t.src_sctn_list) WITH ORDINALITY AS e(part,n)
      WHERE t.artcl_idntfr=$1 AND (n<=12 OR part->>'text' ~* 'isbn|97[89][0-9 -]{10,}') ORDER BY n LIMIT 60")
        .bind(records::id(&job["id"])?).fetch_all(&mut **tx).await?;
    let mut info = extract(&parts, &result["embeddedBibliography"], format);
    let filename = text(&job["name"]).rsplit_once('.').map_or("", |v| v.0);
    let ids = list(&info["candidates"]);
    let id = info["isbn"]
        .as_str()
        .or_else(|| {
            if ids.len() == 1 {
                ids[0].as_str()
            } else {
                None
            }
        })
        .map(str::to_owned);
    if let Some(id) = id {
        if sqlx::query_scalar::<_, bool>("SELECT enabled FROM catalog_isbn_setting WHERE singleton")
            .fetch_one(&mut **tx)
            .await?
        {
            let previous = &job["existing"]["bibliography"]["external"];
            let book = lookup(app, tx, &id)
                .await?
                .or_else(|| previous.is_object().then(|| previous.clone()));
            if let Some(v) = book.filter(|v| text(&v["isbn"]) == id) {
                merge(&mut info, v, filename, format);
            }
        }
    }
    if info["title"].is_null() {
        info["titleCandidate"] = json!(clean(filename));
    }
    result["bibliography"] = info;
    Ok(())
}

#[test]
fn isbn_edition_requires_evidence() {
    assert_eq!(normalize("0-306-40615-2").as_deref(), Some("9780306406157"));
    assert_eq!(
        normalize("urn:isbn:978-0-306-40615-7").as_deref(),
        Some("9780306406157")
    );
    assert_eq!(normalize("9780306406158"), None);
    let meta = json!({"isbns":["9780306406157"]});
    let p = json!({"text":"지은이: 홍길동\n출판사: 테스트\n전자책 ISBN 978-0-306-40615-7","unit":"chapter","start":1});
    let mut b = extract(&[(0, p.clone())], &meta, "epub");
    assert_eq!(b["isbnSource"], "imprint");
    assert_eq!(b["publisher"], "테스트");
    let other = json!({"isbns":["9780131103627"]});
    assert!(extract(&[(0, p)], &other, "epub")["isbn"].is_null());
    let row = json!({"docs":[{"EA_ISBN":"9780306406157","TITLE":"과학","AUTHOR":"홍길동","EBOOK_YN":"N"}]});
    let r = record(NL, "9780306406157", &row).unwrap();
    merge(&mut b, r, "과학", "epub");
    assert!(b["external"].is_null());
    assert_eq!(b["relatedEdition"]["provider"], NL);
    let data =
        json!({"ISBN:9780306406157":{"title":"과학","identifiers":{"isbn_10":["0306406152"]}}});
    assert!(record(OPEN, "9780306406157", &data).is_some());
    assert!(record(OPEN, "9780131103627", &data).is_none());
}
