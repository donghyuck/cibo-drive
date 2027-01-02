// Pure scheduler. Never opens the archive volume or runs external commands.
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const DAY: i64 = 86_400_000;
const KST: i64 = 9 * 3_600_000;

fn millis(value: &Value) -> Option<i64> {
    let t = OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()?;
    Some((t.unix_timestamp_nanos() / 1_000_000) as i64)
}

fn slot(policy: &Value, now: i64) -> Option<i64> {
    if policy["enabled"] != true {
        return None;
    }
    let (hour, minute) = policy["time"].as_str()?.split_once(':')?;
    let h = hour.parse::<i64>().ok()?;
    let m = minute.parse::<i64>().ok()?;
    if !(0..24).contains(&h) || !(0..60).contains(&m) {
        return None;
    }
    let mut day = (now + KST).div_euclid(DAY);
    let offset = (h * 60 + m) * 60_000 - KST;
    if day * DAY + offset > now {
        day -= 1;
    }
    match policy["frequency"].as_str()? {
        "weekly" => {
            let weekday = policy["weekday"].as_i64().filter(|d| (0..7).contains(d))?;
            // Unix day zero was Thursday. Sunday is 0 in the stored policy.
            day -= (day + 4 - weekday).rem_euclid(7);
        }
        "daily" => {}
        _ => return None,
    }
    let start = day * DAY + offset;
    (start >= millis(&policy["changedAt"])?).then_some(start)
}

pub(crate) fn plan(input: &Value) -> Option<Value> {
    let now = millis(&input["now"])?;
    let state = &input["state"];
    let policy = &input["policy"];
    let mut scheduled = state["scheduled"].clone();
    if scheduled.is_null() && millis(&state["slot"]).is_some() {
        let success = millis(&state["lastSuccess"]);
        let covered = state["trigger"] == "manual" && success >= millis(&state["slot"]);
        scheduled = json!({
            "slot":state["slot"], "attempts":state["attempts"].as_u64().unwrap_or(1),
            "startedAt":state["startedAt"], "outcome":state["outcome"]
        });
        if covered {
            scheduled["outcome"] = json!("success");
        }
    }
    let mut trigger = "manual";
    if let Some(start) = slot(policy, now) {
        let same = millis(&scheduled["slot"]) == Some(start);
        let attempts = scheduled["attempts"].as_u64().unwrap_or(3);
        let retry = scheduled["outcome"] != "success"
            && attempts < 3
            && millis(&scheduled["startedAt"]).is_some_and(|t| now - t >= 900_000);
        if !same || retry {
            trigger = "scheduled";
            let t = OffsetDateTime::from_unix_timestamp(start / 1000).ok()?;
            let stamp = t.format(&Rfc3339).ok()?.replace('Z', ".000Z");
            scheduled = json!({
                "slot":stamp, "attempts":if same { attempts + 1 } else { 1 },
                "startedAt":input["now"], "outcome":"running"
            });
        }
    }
    if trigger == "manual" && input["manual"] != true {
        return None;
    }
    Some(json!({"trigger":trigger,"scheduled":scheduled}))
}

pub fn run() -> std::io::Result<()> {
    let cases: Vec<Value> = serde_json::from_reader(std::io::stdin().lock())?;
    let plans: Vec<_> = cases.iter().map(plan).collect();
    println!("{}", json!(plans));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_kst_and_policy_change() {
        let mut p = json!({"enabled":true,"frequency":"weekly","weekday":1,
            "time":"03:00","changedAt":"2026-11-28T18:01:00Z"});
        let now = millis(&json!("2026-12-06T18:00:00Z")).unwrap();
        assert_eq!(slot(&p, now), Some(now));
        assert_eq!(slot(&p, now - 1), Some(now - 7 * DAY));
        p["changedAt"] = json!("2026-11-29T18:01:00Z");
        assert_eq!(slot(&p, now - 1), None);
    }

    #[test]
    fn manual_does_not_consume_retries() {
        let mut input = json!({
            "policy":{"enabled":true,"frequency":"daily","time":"03:00",
                "changedAt":"2026-11-28T00:00:00Z"},
            "now":"2026-11-30T18:00:00Z"
        });
        input["state"] = plan(&input).unwrap();
        input["state"]["scheduled"]["outcome"] = json!("failed");
        input["now"] = json!("2026-11-30T18:14:59Z");
        assert!(plan(&input).is_none());
        input["manual"] = json!(true);
        assert_eq!(plan(&input).unwrap()["scheduled"]["attempts"], 1);
        input["manual"] = json!(false);
        input["now"] = json!("2026-11-30T18:15:00Z");
        assert_eq!(plan(&input).unwrap()["scheduled"]["attempts"], 2);
        input["state"]["scheduled"]["attempts"] = json!(3);
        assert!(plan(&input).is_none());
    }
}
