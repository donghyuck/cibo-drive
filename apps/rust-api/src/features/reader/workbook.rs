// Apply only reviewed value edits to the current workbook. Preserve all other
// ZIP members and worksheet markup. Ambiguous edits require another review.
use crate::*;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};
type Book = BTreeMap<String, Vec<u8>>;
fn stale() -> Error {
    Error(Code::CONFLICT)
}
fn unpack(data: &[u8]) -> Result<Book> {
    let mut z = ZipArchive::new(Cursor::new(data)).map_err(|_| stale())?;
    if z.len() > 512 {
        return Err(stale());
    }
    let mut book = Book::new();
    let mut left = 8 * 1024 * 1024;
    for i in 0..z.len() {
        let file = z.by_index(i).map_err(|_| stale())?;
        let name = file.name().to_owned();
        if file.enclosed_name().is_none()
            || file.size() > left
            || name.contains('\\')
            || name.ends_with(".bin")
            || name.starts_with("xl/externalLinks/")
        {
            return Err(stale());
        }
        let mut bytes = Vec::new();
        file.take(left + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| stale())?;
        left = left.checked_sub(bytes.len() as u64).ok_or_else(stale)?;
        if book.insert(name, bytes).is_some() {
            return Err(stale());
        }
    }
    Ok(book)
}
fn pack(book: &Book) -> Result<Vec<u8>> {
    let mut z = ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in book {
        z.start_file(path.as_str(), SimpleFileOptions::default())
            .map_err(|_| stale())?;
        z.write_all(bytes)?;
    }
    Ok(z.finish().map_err(|_| stale())?.into_inner())
}
fn attr(tag: &BytesStart<'_>, k: &str) -> Result<String> {
    Ok(tag
        .try_get_attribute(k)
        .map_err(|_| stale())?
        .ok_or_else(stale)?
        .unescape_value()
        .map_err(|_| stale())?
        .into_owned())
}
fn xml<'a>(book: &'a Book, path: &str) -> Result<&'a str> {
    let s = std::str::from_utf8(book.get(path).ok_or_else(stale)?).map_err(|_| stale())?;
    if s.contains("<!DOCTYPE") || s.contains("<!ENTITY") {
        return Err(stale());
    }
    Ok(s)
}
fn layout(book: &Book) -> Result<BTreeMap<String, String>> {
    let mut links = BTreeMap::new();
    let mut names = BTreeMap::new();
    for (file, rel) in [
        ("xl/_rels/workbook.xml.rels", true),
        ("xl/workbook.xml", false),
    ] {
        let mut reader = Reader::from_str(xml(book, file)?);
        loop {
            match reader.read_event().map_err(|_| stale())? {
                Event::Eof => break,
                Event::Start(e) | Event::Empty(e)
                    if rel && e.name().as_ref() == b"Relationship" =>
                {
                    let target = attr(&e, "Target")?;
                    let path = if let Some(relative) = target.strip_prefix('/') {
                        relative.into()
                    } else {
                        format!("xl/{target}")
                    };
                    if links.insert(attr(&e, "Id")?, path).is_some() {
                        return Err(stale());
                    }
                }
                Event::Start(e) | Event::Empty(e) if !rel && e.name().as_ref() == b"sheet" => {
                    let path = links.get(&attr(&e, "r:id")?).ok_or_else(stale)?.clone();
                    if !path.starts_with("xl/worksheets/")
                        || names.insert(path, attr(&e, "name")?).is_some()
                    {
                        return Err(stale());
                    }
                }
                _ => {}
            }
        }
    }
    if names.is_empty() {
        return Err(stale());
    }
    Ok(names)
}
struct Cell {
    start: usize,
    end: usize,
    key: String,
    value: Option<String>,
}
fn cells(s: &str) -> Result<(String, Vec<Cell>)> {
    let mut r = Reader::from_str(s);
    let mut skeleton = String::new();
    let mut values = Vec::new();
    let mut keys = BTreeSet::new();
    let mut cursor = 0;
    loop {
        match r.read_event().map_err(|_| stale())? {
            Event::Eof => break,
            Event::Start(e) if e.name().as_ref() == b"c" => {
                let key = attr(&e, "r")?;
                if values.len() >= 20000 || key.len() > 10 || !keys.insert(key.clone()) {
                    return Err(stale());
                }
                let kind = attr(&e, "t").unwrap_or_else(|_| "n".into());
                let start = r.buffer_position() as usize;
                let raw = r.read_text(e.name()).map_err(|_| stale())?;
                let end = start + raw.len();
                let value = match kind.as_str() {
                    "inlineStr" => raw
                        .strip_prefix("<is><t>")
                        .or_else(|| raw.strip_prefix("<is><t xml:space=\"preserve\">"))
                        .and_then(|v| v.strip_suffix("</t></is>")),
                    "b" | "n" => raw.strip_prefix("<v>").and_then(|v| v.strip_suffix("</v>")),
                    _ => None,
                }
                .filter(|v| !v.contains('<'));
                let value = if let Some(v) = value {
                    let text = quick_xml::escape::unescape(v)
                        .map_err(|_| stale())?
                        .into_owned();
                    if (kind == "b" && !matches!(text.as_str(), "0" | "1"))
                        || (kind == "n" && !text.parse::<f64>().is_ok_and(f64::is_finite))
                    {
                        return Err(stale());
                    }
                    skeleton.push_str(&s[cursor..start]);
                    cursor = end;
                    Some(text)
                } else {
                    None
                };
                values.push(Cell {
                    start,
                    end,
                    key,
                    value,
                });
            }
            _ => {}
        }
    }
    skeleton.push_str(&s[cursor..]);
    Ok((skeleton, values))
}
pub fn merge(
    base: &[u8],
    draft: &[u8],
    current: &[u8],
    issue: &Value,
    choices: &Value,
) -> Result<Vec<u8>> {
    let old = unpack(base)?;
    let proposed = unpack(draft)?;
    let mut latest = unpack(current)?;
    let sheets = layout(&old)?;
    if old.keys().ne(proposed.keys()) || old.keys().ne(latest.keys()) {
        return Err(stale());
    }
    for (name, v) in &old {
        if name != "docProps/core.xml"
            && !sheets.contains_key(name)
            && (proposed[name] != *v || latest[name] != *v)
        {
            return Err(stale());
        }
    }
    let previews = issue["previews"].as_array().ok_or_else(stale)?;
    if previews.is_empty()
        || previews.len() > 50
        || issue["count"] != previews.len()
        || choices.as_object().ok_or_else(stale)?.len() != previews.len()
    {
        return Err(stale());
    }
    let mut used = BTreeSet::new();
    let mut applied = false;
    for (path, name) in sheets {
        let (layout, a) = cells(xml(&old, &path)?)?;
        let ours = xml(&proposed, &path)?;
        let (b_layout, b) = cells(ours)?;
        let team = xml(&latest, &path)?;
        let (c_layout, c) = cells(team)?;
        if layout != b_layout || layout != c_layout || a.len() != b.len() || a.len() != c.len() {
            return Err(stale());
        }
        let mut out = String::new();
        let mut cursor = 0;
        for ((old, want), now) in a.iter().zip(&b).zip(&c) {
            if old.key != want.key || old.key != now.key {
                return Err(stale());
            }
            if old.value == want.value || want.value == now.value {
                continue;
            }
            if old.value != now.value {
                let key = format!("{name}!{}", old.key);
                let p = previews
                    .iter()
                    .find(|v| v["key"] == key && v["simple"] == true)
                    .ok_or_else(stale)?;
                for (field, cell) in [("base", old), ("draft", want), ("team", now)] {
                    if p[field]
                        != cell
                            .value
                            .as_ref()
                            .ok_or_else(stale)?
                            .chars()
                            .take(400)
                            .collect::<String>()
                    {
                        return Err(stale());
                    }
                }
                if !used.insert(key.clone()) {
                    return Err(stale());
                }
                match choices[&key].as_str() {
                    Some("team") => continue,
                    Some("draft") => {}
                    _ => return Err(stale()),
                }
            }
            out.push_str(&team[cursor..now.start]);
            out.push_str(&ours[want.start..want.end]);
            cursor = now.end;
            applied = true;
        }
        out.push_str(&team[cursor..]);
        latest.insert(path, out.into_bytes());
    }
    if used.len() != previews.len() {
        return Err(stale());
    }
    if !applied {
        return Ok(current.into());
    }
    let result = pack(&latest)?;
    if result.len() > 2097152 {
        return Err(stale());
    }
    Ok(result)
}

#[test]
fn reviewed_cell_only() {
    let make = |n: u32, f: &str| {
        let mut book = Book::new();
        book.insert(
            "xl/workbook.xml".into(),
            br#"<workbook><sheets><sheet name="Plan" r:id="r1"/></sheets></workbook>"#.to_vec(),
        );
        book.insert("xl/_rels/workbook.xml.rels".into(),br#"<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>"#.to_vec());
        book.insert(
            "xl/worksheets/sheet1.xml".into(),
            format!(r#"<worksheet><c r="A1"><v>{n}</v></c><c r="B1"><f>{f}</f></c></worksheet>"#)
                .into_bytes(),
        );
        pack(&book).ok().unwrap()
    };
    let issue = json!({"count":1,"previews":[{"key":"Plan!A1","base":"1","draft":"2","team":"3","simple":true}]});
    let choice = json!({"Plan!A1":"draft"});
    let merged = merge(
        &make(1, "A1"),
        &make(2, "A1"),
        &make(3, "A1"),
        &issue,
        &choice,
    )
    .ok()
    .unwrap();
    assert_eq!(unpack(&merged).ok(), unpack(&make(2, "A1")).ok());
    assert!(merge(
        &make(1, "A1"),
        &make(2, "A2"),
        &make(3, "A1"),
        &issue,
        &choice
    )
    .is_err());
}
