//! Compare explicit identifiers before interpreting titles and feature names.
use crate::*;
use std::collections::{BTreeSet, HashSet};
use unicode_normalization::UnicodeNormalization;

fn fold(s: &str) -> String {
    s.nfkc()
        .collect::<String>()
        .to_uppercase()
        .replace(['‐', '‑', '–', '—'], "-")
}
fn key(s: &str) -> String {
    s.nfkc()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase()
}
const SCREEN: [&str; 7] = ["UI", "SCR", "CMP", "BO", "FO", "ADM", "USR"];
fn identifiers(s: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let text = fold(s);
    for token in text.split(|c: char| !c.is_alphanumeric() && c != '-') {
        let Some((prefix, tail)) = token.split_once('-') else {
            continue;
        };
        if !SCREEN.contains(&prefix) && !["SFR", "NFR", "REQ", "FR", "SER", "PER"].contains(&prefix)
        {
            continue;
        }
        let mut parts = tail.split('-').peekable();
        if parts
            .peek()
            .is_some_and(|v| !v.is_empty() && v.chars().all(char::is_alphabetic))
        {
            parts.next();
        }
        if parts.peek().is_some_and(|v| (2..=6).contains(&v.len()))
            && parts.all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
        {
            out.insert(token.to_owned());
        }
    }
    out
}
fn features(text: &str) -> Vec<&'static str> {
    let folded = key(text);
    let families: &[(&str, &[&str])] = &[
        ("이상치 처리", &["이상치", "이상응답", "비정상응답"]),
        (
            "교육 전후 진단",
            &[
                "교육전후진단",
                "과정전후진단",
                "교육사전사후진단",
                "과정사전사후진단",
            ],
        ),
        ("진단 결과", &["진단결과", "결과조회팝업"]),
        ("자기개발계획", &["자기개발계획", "idp"]),
        ("메뉴 구조", &["메뉴구조", "대메뉴", "메뉴경로"]),
        (
            "화면 설계",
            &["화면정의서", "화면설계", "디자인시안", "시안c"],
        ),
        (
            "메인 화면",
            &[
                "메인화면",
                "메인페이지",
                "대시보드형메인",
                "대시보드메인",
                "메인대시보드",
            ],
        ),
    ];
    families
        .iter()
        .filter(|(_, words)| words.iter().any(|v| folded.contains(*v)))
        .map(|(name, _)| *name)
        .collect()
}

pub struct Issue {
    pub ids: BTreeSet<String>,
    wbs: Vec<String>,
    features: Vec<&'static str>,
    focus: String,
}
impl Issue {
    pub fn parse(text: &str) -> Self {
        let row: Value = serde_json::from_str(text).unwrap_or_default();
        let title = row["title"].as_str().unwrap_or(text);
        let description = row["description"].as_str().unwrap_or("");
        let body = format!("{title} {description}");
        let focus = format!(
            "{} {}",
            title,
            description.chars().take(400).collect::<String>()
        );
        let mut hints = features(title);
        if hints.is_empty() {
            hints = features(&focus);
        }
        if ["캐릭터", "말풍선", "아이콘", "배너", "색상"]
            .iter()
            .any(|s| title.contains(s))
            && !["디자인", "시안", "레이아웃"]
                .iter()
                .any(|s| title.contains(s))
        {
            hints.clear();
        }
        let upper = fold(&body);
        let wbs = upper
            .match_indices("WBS")
            .filter_map(|(i, _)| {
                if upper[..i].ends_with(|c: char| c.is_ascii_alphanumeric()) {
                    return None;
                }
                let code: String = upper[i + 3..]
                    .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '#' | '-'))
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
                    .collect();
                (code.len() <= 40 && code.bytes().any(|b| b.is_ascii_digit())).then_some(code)
            })
            .collect();
        Self {
            ids: identifiers(&body),
            wbs,
            features: hints,
            focus: key(&focus),
        }
    }
    pub fn link(
        &self,
        task: &Value,
        known: &HashSet<String>,
        exact: bool,
    ) -> Option<(&'static str, String)> {
        let id = fold(task["id"].as_str().unwrap_or(""));
        let name = task["name"].as_str().unwrap_or("");
        let parent = task["isParent"] == true;
        if !self.wbs.is_empty() && !id.is_empty() {
            if self.wbs.contains(&id) {
                return Some((if parent { "scope" } else { "wbs_id" }, id));
            }
            let child = self.wbs.iter().find(|v| {
                !known.contains(*v) && v.rsplit_once('.').is_some_and(|(p, _)| p == id)
            })?;
            return Some(("scope", format!("WBS {child} → {id}")));
        }
        if exact && parent {
            return Some(("scope", name.to_owned()));
        }
        let signals = task["signals"].as_str().unwrap_or(name);
        let ids = identifiers(signals);
        let common: Vec<_> = self.ids.intersection(&ids).collect();
        for code in &ids {
            let prefix = code.split_once('-')?.0;
            let same = |v: &String| v.split_once('-').is_some_and(|(p, _)| p == prefix);
            if self.ids.iter().any(same) && !common.iter().any(|v| same(v)) {
                return None;
            }
        }
        if !common.is_empty() {
            let screen = common
                .iter()
                .all(|s| s.split_once('-').is_some_and(|(p, _)| SCREEN.contains(&p)));
            if !screen || !exact {
                return Some((
                    if screen { "screen" } else { "identifier" },
                    common[0].to_string(),
                ));
            }
        }
        if exact {
            return Some(("title", name.to_owned()));
        }
        let feature = key(task["feature"].as_str().unwrap_or(""));
        if feature.chars().count() >= 4 && self.focus.contains(&feature) {
            return Some(("feature", feature));
        }
        let hints = features(signals);
        for h in &self.features {
            if hints.contains(h) {
                return Some((
                    if matches!(*h, "화면 설계" | "메뉴 구조") {
                        "scope"
                    } else {
                        "feature"
                    },
                    h.to_string(),
                ));
            }
        }
        if self.features.contains(&"메인 화면") && hints.contains(&"화면 설계") {
            return Some(("scope", "메인 화면 → 화면 설계".into()));
        }
        None
    }
}

pub fn status(kind: &str, n: usize) -> &'static str {
    match (kind, n) {
        (_, 0) => "unmapped",
        (_, 2..) => "ambiguous",
        ("screen", _) => "screen_match",
        ("feature", _) => "similar_function",
        ("scope", _) => "broader_scope",
        _ => "direct",
    }
}
