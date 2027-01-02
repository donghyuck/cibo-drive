// Disconnect the local association only. Never delete a remote object.
use crate::*;
use axum::{extract::MatchedPath, routing::delete};

async fn disconnect(
    State(app): State<App>,
    h: HeaderMap,
    route: MatchedPath,
    Path(id): Path<Uuid>,
) -> Result<Code> {
    let mut a = management::member(&app, &h, false).await?;
    let sql = match route.as_str() {
        "/api/personal-drives/{id}" => {
            "DELETE FROM personal_drive_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/personal-svn/{id}" => {
            "DELETE FROM personal_svn_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/gitlab/connections/{id}" => {
            "DELETE FROM gitlab_connection WHERE id=$1 AND account_id=$2"
        }
        "/api/gitlab/projects/{id}" => {
            "DELETE FROM gitlab_project p USING gitlab_connection c
             WHERE p.id=$1 AND p.connection_id=c.id AND c.account_id=$2
             AND (p.space_id=$3 OR p.space_id IS NULL)"
        }
        _ => return Err(Error(Code::NOT_FOUND)),
    };
    let mut query = sqlx::query(sql).bind(id).bind(a.uid);
    if route.as_str() == "/api/gitlab/projects/{id}" {
        query = query.bind(a.space);
    }
    if query.execute(&mut *a.tx).await?.rows_affected() != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}

async fn settings(
    State(app): State<App>,
    h: HeaderMap,
    Path(folder): Path<Uuid>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    let allowed: bool = sqlx::query_scalar(
        "SELECT team_role_cd IN ('editor','admin') FROM doc_space_acs_authrt
         WHERE doc_space_idntfr=$1 AND acnt_idntfr=$2",
    )
    .bind(a.space)
    .bind(a.uid)
    .fetch_one(&mut *a.tx)
    .await?;
    if !allowed {
        return Err(Error(Code::FORBIDDEN));
    }
    let data: Value = sqlx::query_scalar(concat!(
        include_str!("../../platform/sql/tree.sql"),
        "SELECT jsonb_build_object('settings',(
          SELECT jsonb_build_object('connectionId',p.connection_id,'path',p.directory,
           'address',c.address,'create',p.allow_create,'update',p.allow_update,
           'delete',p.allow_delete,'push',jsonb_build_object(
             'create',p.push_create,'update',p.push_update,'delete',p.push_delete))
          FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
          WHERE p.folder_id=$4 AND p.space_id=$1 AND c.account_id=$2))
         FROM tree WHERE artcl_idntfr=$4 AND s3_objt_key IS NULL"
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(false)
    .bind(folder)
    .fetch_one(&mut *a.tx)
    .await?;
    Ok(Json(data))
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-drives/{id}", delete(disconnect))
        .route("/api/personal-svn/{id}", delete(disconnect))
        .route("/api/gitlab/connections/{id}", delete(disconnect))
        .route("/api/gitlab/projects/{id}", delete(disconnect))
        .route(
            "/api/personal-svn/folders/{id}/import",
            post(dav::save_folder),
        )
        .route(
            "/api/personal-svn/folders/{id}/settings",
            get(settings).put(dav::save_folder),
        )
}
