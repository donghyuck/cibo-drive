use super::service::{assign, grants, Grant};
// Account operations are restricted to the isolated server. Lock accounts in ID order.
use crate::features::accounts::repo;
use crate::*;
use cloud_auth::{bad, denied};
use std::collections::BTreeSet;
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
async fn close(app: &Server, h: &HeaderMap, target: Option<Uuid>, v: Value) -> Result<Response> {
    let mut tx = app.pool.begin().await?;
    let caller: Uuid = repo::session_owner()
        .bind(cookie(h)?)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error(Code::UNAUTHORIZED))?;
    let id = target.unwrap_or(caller);
    let permanent = target.is_some();
    if target == Some(caller)
        || v["id"] != json!(id)
        || v["action"] != if permanent { "delete" } else { "withdraw" }
    {
        return Err(denied());
    }
    repo::lock_accounts(&mut tx, caller, id).await?;
    let allowed = repo::verify_session()
        .bind(cookie(h)?)
        .bind(caller)
        .bind(permanent)
        .bind(header(h, "x-cibo-team"))
        .fetch_optional(&mut *tx)
        .await?;
    if allowed.is_none() {
        return Err(denied());
    }
    repo::verify_identity()
        .bind(id)
        .bind(v["email"].as_str())
        .bind(login::master())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(conflict)?;
    if permanent {
        repo::purge(&mut tx, id).await?;
        tx.commit().await?;
        return Ok(Json(json!({"deleted":true})).into_response());
    }
    repo::disconnect(&mut tx, id).await?;
    let until: String = repo::schedule_deletion(&mut tx, id).await?;
    tx.commit().await?;
    Ok((
        [(
            "set-cookie",
            "cibo_session=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict",
        )],
        Json(json!({"until":until})),
    )
        .into_response())
}
async fn withdraw(State(app): State<App>, h: HeaderMap, Json(v): Json<Value>) -> Result<Response> {
    close(&app, &h, None, v).await
}
async fn delete(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Response> {
    close(&app, &h, Some(id), v).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Team {
    space_id: i32,
    role: String,
    purge: bool,
    access: bool,
    drive_permissions: Vec<Grant>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    role: String,
    status: String,
    access: bool,
    purge: Option<bool>,
    team_role: Option<String>,
    drive_permissions: Option<Vec<Grant>>,
    additional_spaces: Option<Vec<Team>>,
}
async fn edit(
    State(app): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Result<Code> {
    let mut a = management::member(&app, &h, true).await?;
    if ["teamRole", "drivePermissions", "additionalSpaces", "purge"]
        .iter()
        .any(|k| v.get(k).is_some_and(Value::is_null))
    {
        return Err(bad());
    }
    let s: Settings = serde_json::from_value(v).map_err(|_| bad())?;
    let valid = |role: &str| matches!(role, "admin" | "viewer" | "editor");
    if !valid(&s.role)
        || s.team_role.as_deref().is_some_and(|r| !valid(r))
        || !matches!(s.status.as_str(), "pending" | "active" | "suspended")
    {
        return Err(bad());
    }
    let default: i32 = repo::default_space(&mut a.tx, id).await?.unwrap_or(1);
    let mut spaces = BTreeSet::from([default]);
    for team in s.additional_spaces.iter().flatten() {
        if !spaces.insert(team.space_id)
            || team.space_id <= 0
            || spaces.len() > 51
            || !valid(&team.role)
            || grants(&team.drive_permissions)? && team.role == "viewer"
        {
            return Err(bad());
        }
    }
    for space in spaces {
        repo::lock_space(&mut a.tx, space).await?.ok_or_else(bad)?;
    }
    let subject: String = repo::subject(&mut a.tx, id).await?;
    if subject == login::master() && (s.role != "admin" || s.status != "active") {
        return Err(bad());
    }
    let membership: Option<(i32, bool, bool)> = repo::membership(&mut a.tx, id).await?;
    if membership.map_or(1, |m| m.0) != default {
        return Err(conflict());
    }
    let writes = if let Some(ref items) = s.drive_permissions {
        Some(grants(items)?)
    } else {
        membership.filter(|m| m.1).map(|m| m.2)
    };
    let role = s
        .team_role
        .as_deref()
        .unwrap_or(if s.role == "admin" || writes.is_none() {
            &s.role
        } else if writes == Some(true) {
            "editor"
        } else {
            "viewer"
        });
    if role == "viewer" && writes == Some(true) {
        return Err(bad());
    }
    repo::update_identity()
        .bind(id)
        .bind(s.status)
        .bind(s.role.as_str())
        .execute(&mut *a.tx)
        .await?;
    if s.access {
        let n = repo::update_membership()
            .bind(id)
            .bind(role)
            .bind(s.team_role.is_some())
            .bind(s.purge)
            .bind(s.drive_permissions.is_some())
            .execute(&mut *a.tx)
            .await?;
        if n.rows_affected() != 1 {
            return Err(conflict());
        }
        if let Some(ref items) = s.drive_permissions {
            assign(&mut a.tx, id, default, items).await?
        }
    } else {
        repo::clear_memberships(&mut a.tx, id).await?;
    }
    if let Some(other) = s.additional_spaces {
        for team in other {
            if !team.access {
                repo::remove_membership()
                    .bind(id)
                    .bind(team.space_id)
                    .execute(&mut *a.tx)
                    .await?;
                continue;
            }
            let n = repo::change_role()
                .bind(id)
                .bind(team.space_id)
                .bind(team.role)
                .bind(team.purge)
                .execute(&mut *a.tx)
                .await?;
            if n.rows_affected() != 1 {
                return Err(conflict());
            }
            assign(&mut a.tx, id, team.space_id, &team.drive_permissions).await?;
        }
        repo::set_default(&mut a.tx, id).await?;
    }
    repo::record_change(&mut a.tx, a.uid, id).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/accounts/{id}", post(edit))
        .route("/api/admin/accounts/{id}/delete", post(delete))
        .route("/api/me/withdraw", post(withdraw))
}
