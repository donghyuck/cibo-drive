// Account operations are restricted to the isolated server. Lock accounts in ID order.
use super::*;
use cloud_auth::{bad, denied};
use std::collections::BTreeSet;
fn conflict() -> Error {
    Error(Code::CONFLICT)
}
async fn disconnect(tx: &mut Tx, id: Uuid) -> Result<()> {
    for query in [
        "DELETE FROM lgn_ssn WHERE acnt_idntfr=$1",
        "DELETE FROM mcp_acs_tkn WHERE acnt_idntfr=$1",
        "DELETE FROM personal_drive_oauth WHERE account_id=$1",
        "DELETE FROM team_invite WHERE issuer=$1 OR recipient=$1",
        "UPDATE ai_folder_policy SET chatgpt_reader=NULL WHERE chatgpt_reader=$1",
        "DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1",
    ] {
        sqlx::query(query).bind(id).execute(&mut **tx).await?;
    }
    Ok(())
}
async fn purge(tx: &mut Tx, id: Uuid) -> Result<()> {
    disconnect(tx, id).await?;
    for table in [
        "personal_drive_connection",
        "personal_mail_connection",
        "personal_svn_connection",
        "gitlab_connection",
    ] {
        sqlx::query(&format!("DELETE FROM {table} WHERE account_id=$1"))
            .bind(id)
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("SAVEPOINT remove_account")
        .execute(&mut **tx)
        .await?;
    if let Err(e) = sqlx::query("DELETE FROM user_acnt WHERE acnt_idntfr=$1")
        .bind(id)
        .execute(&mut **tx)
        .await
    {
        if !e
            .as_database_error()
            .is_some_and(|e| e.is_foreign_key_violation())
        {
            return Err(e.into());
        }
        sqlx::query("ROLLBACK TO SAVEPOINT remove_account")
            .execute(&mut **tx)
            .await?;
        sqlx::query("UPDATE user_acnt SET oidc_issuer='urn:cibo:closed',oidc_subject=gen_random_uuid()::text,user_eml_addr='deleted-'||gen_random_uuid()::text||'@example.invalid',prfl_img_url=NULL,acnt_stts_cd='suspended',role_cd='viewer',onboarding_seen_at=NULL,withdraw_until=NULL WHERE acnt_idntfr=$1").bind(id).execute(&mut **tx).await?;
    }
    sqlx::query("RELEASE SAVEPOINT remove_account")
        .execute(&mut **tx)
        .await?;
    Ok(())
}
async fn close(app: &Server, h: &HeaderMap, target: Option<Uuid>, v: Value) -> Result<Response> {
    let mut tx = app.pool.begin().await?;
    let caller: Uuid = sqlx::query_scalar(
        "SELECT acnt_idntfr FROM lgn_ssn WHERE ssn_tkn_sha256=$1 AND expry_dt>now()",
    )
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
    sqlx::query("SELECT acnt_idntfr FROM user_acnt WHERE acnt_idntfr IN ($1,$2) ORDER BY acnt_idntfr FOR UPDATE").bind(caller).bind(id).fetch_all(&mut *tx).await?;
    let allowed=sqlx::query("SELECT 1 FROM user_acnt a JOIN lgn_ssn s USING(acnt_idntfr) WHERE s.ssn_tkn_sha256=$1 AND s.expry_dt>now() AND a.acnt_idntfr=$2 AND a.acnt_stts_cd='active' AND (NOT $3 OR a.role_cd='admin') AND ($4::text IS NULL OR $4=coalesce(s.active_space_idntfr,0)::text)").bind(cookie(h)?).bind(caller).bind(permanent).bind(header(h,"x-cibo-team")).fetch_optional(&mut *tx).await?;
    if allowed.is_none() {
        return Err(denied());
    }
    sqlx::query("SELECT 1 FROM user_acnt WHERE acnt_idntfr=$1 AND user_eml_addr=$2 AND oidc_issuer='https://accounts.google.com' AND oidc_subject<>$3 AND role_cd<>'admin' AND NOT EXISTS(SELECT 1 FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND team_role_cd='admin')").bind(id).bind(v["email"].as_str()).bind(login::master()).fetch_optional(&mut *tx).await?.ok_or_else(conflict)?;
    if permanent {
        purge(&mut tx, id).await?;
        tx.commit().await?;
        return Ok(Json(json!({"deleted":true})).into_response());
    }
    disconnect(&mut tx, id).await?;
    let until:String=sqlx::query_scalar(r#"UPDATE user_acnt SET acnt_stts_cd='suspended',role_cd='viewer',withdraw_until=now()+interval '720 hours' WHERE acnt_idntfr=$1 RETURNING to_char(withdraw_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#).bind(id).fetch_one(&mut *tx).await?;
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
struct Grant {
    storage_id: i32,
    read: bool,
    create: bool,
    update: bool,
    delete: bool,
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
fn grants(items: &[Grant]) -> Result<bool> {
    let mut ids = BTreeSet::new();
    if items.len() > 256
        || items.iter().any(|g| {
            g.storage_id <= 0
                || !ids.insert(g.storage_id)
                || !g.read && (g.create || g.update || g.delete)
        })
    {
        return Err(bad());
    }
    Ok(items.iter().any(|g| g.create || g.update || g.delete))
}
async fn assign(tx: &mut Tx, id: Uuid, space: i32, items: &[Grant]) -> Result<()> {
    sqlx::query("DELETE FROM team_drive_permission WHERE account_id=$1 AND space_id=$2")
        .bind(id)
        .bind(space)
        .execute(&mut **tx)
        .await?;
    for g in items {
        sqlx::query("SELECT 1 FROM object_storage s JOIN doc_artcl r ON r.storage_id=s.storage_id AND r.doc_space_idntfr=s.owner_space_idntfr AND r.up_artcl_idntfr IS NULL AND r.del_grp_idntfr IS NULL WHERE s.storage_id=$1 AND s.owner_space_idntfr=$2").bind(g.storage_id).bind(space).fetch_optional(&mut **tx).await?.ok_or_else(bad)?;
        if g.read {
            sqlx::query("INSERT INTO team_drive_permission(account_id,space_id,storage_id,can_read,can_create,can_update,can_delete) VALUES($1,$2,$3,true,$4,$5,$6)").bind(id).bind(space).bind(g.storage_id).bind(g.create).bind(g.update).bind(g.delete).execute(&mut **tx).await?;
        }
    }
    Ok(())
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
    let default: i32 = sqlx::query_scalar(
        "SELECT doc_space_idntfr FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn",
    )
    .bind(id)
    .fetch_optional(&mut *a.tx)
    .await?
    .unwrap_or(1);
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
        sqlx::query("SELECT 1 FROM doc_space WHERE doc_space_idntfr=$1 FOR UPDATE")
            .bind(space)
            .fetch_optional(&mut *a.tx)
            .await?
            .ok_or_else(bad)?;
    }
    let subject:String=sqlx::query_scalar("SELECT oidc_subject FROM user_acnt WHERE acnt_idntfr=$1 AND withdraw_until IS NULL AND oidc_issuer<>'urn:cibo:closed' FOR UPDATE").bind(id).fetch_one(&mut *a.tx).await?;
    if subject == login::master() && (s.role != "admin" || s.status != "active") {
        return Err(bad());
    }
    let membership:Option<(i32,bool,bool)>=sqlx::query_as("SELECT doc_space_idntfr,root_acl_enabled,EXISTS(SELECT FROM team_drive_permission WHERE account_id=$1 AND space_id=m.doc_space_idntfr AND (can_create OR can_update OR can_delete)) FROM doc_space_acs_authrt m WHERE acnt_idntfr=$1 AND default_yn").bind(id).fetch_optional(&mut *a.tx).await?;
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
    sqlx::query("UPDATE user_acnt SET acnt_stts_cd=$2,role_cd=$3 WHERE acnt_idntfr=$1")
        .bind(id)
        .bind(s.status)
        .bind(s.role.as_str())
        .execute(&mut *a.tx)
        .await?;
    if s.access {
        let n=sqlx::query("UPDATE doc_space_acs_authrt SET team_role_cd=$2,trash_purge_yn=CASE WHEN doc_space_idntfr=1 OR $3 THEN coalesce($4,trash_purge_yn) ELSE trash_purge_yn END,root_acl_enabled=root_acl_enabled OR $5 WHERE acnt_idntfr=$1 AND default_yn").bind(id).bind(role).bind(s.team_role.is_some()).bind(s.purge).bind(s.drive_permissions.is_some()).execute(&mut *a.tx).await?;
        if n.rows_affected() != 1 {
            return Err(conflict());
        }
        if let Some(ref items) = s.drive_permissions {
            assign(&mut a.tx, id, default, items).await?
        }
    } else {
        sqlx::query("DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn")
            .bind(id)
            .execute(&mut *a.tx)
            .await?;
    }
    if let Some(other) = s.additional_spaces {
        for team in other {
            if !team.access {
                sqlx::query(
                    "DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2",
                )
                .bind(id)
                .bind(team.space_id)
                .execute(&mut *a.tx)
                .await?;
                continue;
            }
            let n=sqlx::query("UPDATE doc_space_acs_authrt SET team_role_cd=$3,trash_purge_yn=$4,root_acl_enabled=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2").bind(id).bind(team.space_id).bind(team.role).bind(team.purge).execute(&mut *a.tx).await?;
            if n.rows_affected() != 1 {
                return Err(conflict());
            }
            assign(&mut a.tx, id, team.space_id, &team.drive_permissions).await?;
        }
        sqlx::query("UPDATE doc_space_acs_authrt SET default_yn=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=(SELECT min(doc_space_idntfr) FROM doc_space_acs_authrt WHERE acnt_idntfr=$1) AND NOT EXISTS(SELECT FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn)").bind(id).execute(&mut *a.tx).await?;
    }
    sqlx::query("INSERT INTO chg_hstry(oprtr_acnt_idntfr,job_type_cd,trgt_idntfr) VALUES($1,'account.update',$2)").bind(a.uid).bind(id).execute(&mut *a.tx).await?;
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/accounts/{id}", post(edit))
        .route("/api/admin/accounts/{id}/delete", post(delete))
        .route("/api/me/withdraw", post(withdraw))
}
