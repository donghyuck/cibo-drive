use super::repo;
use crate::*;
use cloud_auth::denied;
pub(super) async fn role(a: &mut Actor) -> Result<String> {
    repo::team_role(&mut a.tx, a.uid, a.space)
        .await?
        .ok_or_else(denied)
}

pub(super) fn changed() -> Error {
    Error(Code::CONFLICT)
}

pub(super) async fn inverse(
    a: &mut Actor,
    id: Uuid,
    op: &str,
    before: &Value,
    parent: &Value,
) -> Result<()> {
    let ops = match op {
        "move" => {
            let dest = records::id(&before["parent"])?;
            repo::allow_create()
                .bind(a.space)
                .bind(dest)
                .fetch_optional(&mut *a.tx)
                .await?
                .ok_or_else(denied)?;
            vec!["update", "delete"]
        }
        "trash" => vec!["delete"],
        "restore" => vec!["create"],
        "rename" => vec!["update"],
        _ => return Err(changed()),
    };
    let allowed: Option<bool> = repo::can_reverse()
        .bind(a.space)
        .bind(id)
        .bind((op == "restore").then_some(id))
        .bind(ops)
        .fetch_one(&mut *a.tx)
        .await?;
    if allowed != Some(true) {
        return Err(denied());
    }
    entries::apply(
        a,
        id,
        op,
        &json!({"expectedParent":parent,"parent":before["parent"],"name":before["name"]}),
    )
    .await
}

pub(super) fn reconcile(
    base: &str,
    draft: &str,
    team: &str,
    issue: &Value,
    choices: &Value,
) -> Result<String> {
    fn lines(s: &str) -> Result<Vec<&str>> {
        if s.len() > 2 * 1024 * 1024 || s.contains(['\0', '\r']) {
            return Err(changed());
        }
        let lines: Vec<_> = s.split_inclusive('\n').collect();
        if lines.len() > 20000 {
            return Err(changed());
        }
        Ok(lines)
    }
    let base = lines(base)?;
    let draft = lines(draft)?;
    let team = lines(team)?;
    let previews = issue["previews"].as_array().ok_or_else(changed)?;
    let decisions = choices.as_object().ok_or_else(changed)?;
    if base.len() != draft.len()
        || base.len() != team.len()
        || previews.is_empty()
        || previews.len() != decisions.len()
        || previews.len() > 50
        || issue["count"] != json!(previews.len())
    {
        return Err(changed());
    }
    let mut count = 0;
    let mut text = String::new();
    for (index, ((base, draft), team)) in base.into_iter().zip(draft).zip(team).enumerate() {
        if base == draft || team == draft {
            text.push_str(team)
        } else if base == team {
            text.push_str(draft)
        } else {
            let key = format!("line:{}:{}", index + 1, index + 1);
            let p = previews
                .iter()
                .find(|v| v["key"] == key && v["simple"] == true)
                .ok_or_else(changed)?;
            for (field, content) in [("base", base), ("team", team), ("draft", draft)] {
                if p[field] != content.chars().take(400).collect::<String>() {
                    return Err(changed());
                }
            }
            text.push_str(match decisions.get(&key).and_then(Value::as_str) {
                Some("team") => team,
                Some("draft") => draft,
                _ => return Err(changed()),
            });
            count += 1;
        }
    }
    if count != previews.len() || text.len() > 2 * 1024 * 1024 {
        return Err(changed());
    }
    Ok(text)
}
