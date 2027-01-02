use super::{draft::New, repo};
use crate::*;
use std::collections::HashSet;
pub(crate) fn valid_address(s: &str) -> bool {
    let Some((name, domain)) = s.split_once('@') else {
        return false;
    };
    s.len() <= 254
        && !name.is_empty()
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
        && domain.contains('.')
        && domain.split('.').all(|p| {
            !p.is_empty()
                && !p.starts_with('-')
                && !p.ends_with('-')
                && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}
pub(super) async fn grant(a: &mut Actor) -> Result<Uuid> {
    Ok(repo::token(&mut a.tx, &a.digest, a.uid, a.space).await?)
}
pub(super) async fn account(a: &mut Actor, id: Uuid) -> Result<(String, String, Uuid, bool)> {
    repo::account(&mut a.tx, a.uid, id)
        .await?
        .ok_or(Error(Code::FORBIDDEN))
}
pub(super) async fn threaded(
    a: &mut Actor,
    input: &mut New,
    from: &str,
    ai: bool,
) -> Result<Option<String>> {
    let bad = cloud_auth::bad;
    if input.mode == "new" {
        if input.source.is_some() {
            return Err(bad());
        }
        return Ok(None);
    }
    let reply = matches!(input.mode.as_str(), "reply" | "replyAll");
    if (!reply && input.mode != "forward")
        || (reply && (!input.to.is_empty() || !input.cc.is_empty() || !input.bcc.is_empty()))
        || (!reply && input.to.is_empty())
    {
        return Err(bad());
    }
    if ai && !a.allows(&["mail:read"]) {
        return Err(cloud_auth::denied());
    }
    let mut source = input.source.take().ok_or_else(bad)?;
    if !source.as_object().is_some_and(|s| {
        s.keys()
            .all(|k| matches!(k.as_str(), "folder" | "uid" | "uidValidity" | "messageRef"))
    }) {
        return Err(bad());
    }
    source["connectionId"] = json!(input.connection_id);
    let original = mailbox::call(a, &source, "read_mail", ai).await?;
    let subject = original["subject"].as_str().ok_or_else(bad)?;
    if input.subject.is_empty() {
        let clean = subject.replace(|c: char| c.is_ascii_control(), " ");
        let base = clean
            .split_once(':')
            .filter(|(prefix, _)| {
                matches!(prefix.to_ascii_lowercase().as_str(), "re" | "fw" | "fwd")
            })
            .map(|(_, s)| s.trim_start())
            .unwrap_or(&clean);
        input.subject = format!("{}: {base}", if reply { "Re" } else { "Fwd" });
    }
    if reply {
        let mut seen = HashSet::from([from.to_ascii_lowercase()]);
        let mut add = |field: &str, out: &mut Vec<String>| -> Result<()> {
            for v in original[field].as_array().ok_or_else(bad)? {
                let address = v.as_str().filter(|s| valid_address(s)).ok_or_else(bad)?;
                if seen.insert(address.to_ascii_lowercase()) {
                    out.push(address.into())
                }
            }
            Ok(())
        };
        add(
            if original["replyTo"] == json!([]) {
                "from"
            } else {
                "replyTo"
            },
            &mut input.to,
        )?;
        if input.mode == "replyAll" {
            add("to", &mut input.cc)?;
            add("cc", &mut input.cc)?;
        }
        if input.to.is_empty() && !input.cc.is_empty() {
            input.to.push(input.cc.remove(0))
        }
        return Ok(original["messageId"]
            .as_str()
            .filter(|s| {
                s.len() <= 502
                    && s.starts_with('<')
                    && s.ends_with('>')
                    && s.len() > 2
                    && !s[1..s.len() - 1].contains(['<', '>'])
                    && !s.chars().any(|c| c.is_control() || c.is_whitespace())
            })
            .map(str::to_owned));
    }
    if original["truncated"] != false {
        return Err(Error(Code::CONFLICT));
    }
    let senders = original["from"]
        .as_array()
        .ok_or_else(bad)?
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    let date = original["date"].as_str().unwrap_or("");
    let text = original["text"].as_str().ok_or_else(bad)?;
    input.body.push_str(&format!(
        "\n\n---- 전달된 메일 ----\n보낸 사람: {senders}\n날짜: {date}\n제목: {subject}\n\n{text}"
    ));
    Ok(None)
}

pub(super) async fn chat_enabled(a: &mut Actor, connection: Uuid) -> Result<bool> {
    Ok(repo::chat_enabled(
        &mut a.tx,
        params!(
            connection,
            a.uid,
            a.space,
            &a.digest,
            format!("{}/api/mcp", cloud_auth::origin())
        ),
    )
    .await?)
}
// Never retry uncertain delivery after a disconnect.

pub(super) fn validate(input: &New, limit: usize) -> Result<()> {
    let subject = input.subject.trim();
    let body = input.body.trim();
    let mut seen = HashSet::new();
    if input.file_ids.len() > 10
        || input.to.is_empty()
        || body.is_empty()
        || body.contains('\0')
        || body.encode_utf16().count() > limit
        || subject.is_empty()
        || subject.encode_utf16().count() > 500
        || subject.chars().any(|c| c.is_ascii_control())
        || input.to.len() + input.cc.len() + input.bcc.len() > 30
        || input
            .to
            .iter()
            .chain(&input.cc)
            .chain(&input.bcc)
            .any(|s| !valid_address(s) || !seen.insert(s.to_ascii_lowercase()))
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    Ok(())
}
