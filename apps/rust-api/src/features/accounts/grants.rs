// All writes in this module are scoped to the current web session's account.
// Revoking mail access invalidates outstanding send and attachment approvals.
use crate::*;
use axum::routing::patch;

const RETURN_FIELDS: &str = " RETURNING jsonb_build_object(
  'id',id,'provider',provider,'address',address,'mcpEnabled',mcp_enabled,
  'attachmentEnabled',attachment_enabled,'sendEnabled',send_enabled,
  'chatSendEnabled',chat_send_token_id IS NOT NULL,'chatSendTokenId',chat_send_token_id,
  'driveAttachmentEnabled',drive_attachment_enabled)";

async fn toggle(
    State(app): State<App>,
    h: HeaderMap,
    uri: axum::http::Uri,
    Path(id): Path<Uuid>,
    Json(args): Json<Value>,
) -> Result<Json<Value>> {
    let mut a = actor(&app, &h, false).await?;
    if args.as_object().is_none_or(|v| v.len() != 1) {
        return Err(Error(Code::BAD_REQUEST));
    }
    let field = uri.path().rsplit('/').next().unwrap_or_default();
    let statement = match field {
        "chat-send" => "UPDATE personal_mail_connection SET chat_send_token_id=$3,
           send_version=CASE WHEN chat_send_token_id IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE send_version END
           WHERE id=$1 AND account_id=$2 AND ($3::uuid IS NULL OR (mcp_enabled AND send_enabled AND EXISTS(
           SELECT 1 FROM mcp_acs_tkn WHERE tkn_idntfr=$3 AND acnt_idntfr=$2
           AND (doc_space_idntfr=$4 OR (personal_mail_yn AND (personal_mail_connection.provider='bizbee'
             OR (personal_naver_yn AND doc_space_idntfr IS NULL))))
           AND (service_scopes IS NULL OR 'mail:send'=ANY(service_scopes)) AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex')
           AND oauth_rsrc_url=$5 AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now())))",
        "send" => "UPDATE personal_mail_connection SET send_enabled=$3,
           chat_send_token_id=CASE WHEN $3 THEN chat_send_token_id ELSE NULL END,
           drive_attachment_enabled=drive_attachment_enabled AND $3,send_version=gen_random_uuid()
           WHERE id=$1 AND account_id=$2 AND (NOT $3 OR mcp_enabled)",
        "attachments" => "UPDATE personal_mail_connection SET attachment_enabled=$3
           WHERE id=$1 AND account_id=$2 AND mcp_enabled",
        "drive-attachments" => "UPDATE personal_mail_connection SET drive_attachment_enabled=$3,
           drive_attachment_version=CASE WHEN drive_attachment_enabled IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE drive_attachment_version END
           WHERE id=$1 AND account_id=$2 AND (NOT $3 OR (mcp_enabled AND send_enabled))",
        _ => "UPDATE personal_mail_connection SET mcp_enabled=$3,send_enabled=send_enabled AND $3,
           chat_send_token_id=CASE WHEN $3 THEN chat_send_token_id ELSE NULL END,
           drive_attachment_enabled=drive_attachment_enabled AND $3,send_version=gen_random_uuid(),
           attachment_enabled=attachment_enabled AND $3 WHERE id=$1 AND account_id=$2",
    };
    let sql = format!("{statement}{RETURN_FIELDS}");
    let query = sqlx::query_scalar::<_, Value>(&sql).bind(id).bind(a.uid);
    let bound = if field == "chat-send" {
        let token = match args.get("tokenId") {
            Some(Value::Null) => None,
            Some(v) => Some(records::id(v)?),
            None => return Err(Error(Code::BAD_REQUEST)),
        };
        query
            .bind(token)
            .bind(a.space)
            .bind(format!("{}/api/mcp", cloud_auth::origin()))
    } else {
        query.bind(args["enabled"].as_bool().ok_or(Error(Code::BAD_REQUEST))?)
    };
    let row = bound.fetch_optional(&mut *a.tx).await?.ok_or(Error(
        if Uuid::parse_str(field).is_ok() {
            Code::NOT_FOUND
        } else {
            Code::FORBIDDEN
        },
    ))?;
    a.tx.commit().await?;
    Ok(Json(row))
}

async fn remove(State(app): State<App>, h: HeaderMap, Path(id): Path<Uuid>) -> Result<Code> {
    let mut a = actor(&app, &h, false).await?;
    let row = sqlx::query("DELETE FROM personal_mail_connection WHERE id=$1 AND account_id=$2")
        .bind(id)
        .bind(a.uid)
        .execute(&mut *a.tx)
        .await?;
    if row.rows_affected() != 1 {
        return Err(Error(Code::NOT_FOUND));
    }
    a.tx.commit().await?;
    Ok(Code::NO_CONTENT)
}

async fn tokens(State(app): State<App>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    let mut a = actor(&app, &h, false).await?;
    let rows = sqlx::query_scalar("SELECT jsonb_build_object('id',tkn_idntfr,'name',tkn_nm,
         'issued_at',to_char(reg_dt AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
         'companyOnly',(doc_space_idntfr IS NULL OR doc_space_idntfr IS DISTINCT FROM $2) AND NOT personal_naver_yn)
       FROM mcp_acs_tkn WHERE acnt_idntfr=$1 AND (doc_space_idntfr=$2 OR personal_mail_yn)
       AND (service_scopes IS NULL OR 'mail:send'=ANY(service_scopes)) AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex') AND oauth_rsrc_url=$3
       AND pkce_challenge IS NULL AND coalesce(rfrsh_expry_dt,expry_dt)>now() ORDER BY reg_dt DESC")
       .bind(a.uid).bind(a.space).bind(format!("{}/api/mcp",cloud_auth::origin())).fetch_all(&mut *a.tx).await?;
    Ok(Json(rows))
}

async fn sending(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    actor(&app, &h, false).await?;
    let host = env::var("CIBO_BIZBEE_SMTP_HOST").unwrap_or_default();
    let port = env::var("CIBO_BIZBEE_SMTP_PORT").unwrap_or_default();
    let bizbee = !host.trim().is_empty()
        && host
            .trim()
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        && matches!(port.trim(), "" | "465" | "587");
    Ok(Json(json!({"naver":true,"bizbee":bizbee})))
}

async fn connections(State(app): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let mut a = management::member(&app, &h, false).await?;
    let entries: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',id,'address',address,'username',username)
      FROM personal_svn_connection WHERE account_id=$1 ORDER BY address,username",
    )
    .bind(a.uid)
    .fetch_all(&mut *a.tx)
    .await?;
    Ok(Json(
        json!({"configured":web::configured(),"connections":entries}),
    ))
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/personal-svn", get(connections).post(dav::connect))
        .route("/api/personal-mail/sending", get(sending))
        .route("/api/personal-mail/chat-send-connections", get(tokens))
        .route("/api/personal-mail/{id}", patch(toggle).delete(remove))
        .route("/api/personal-mail/{id}/send", patch(toggle))
        .route("/api/personal-mail/{id}/chat-send", patch(toggle))
        .route("/api/personal-mail/{id}/attachments", patch(toggle))
        .route("/api/personal-mail/{id}/drive-attachments", patch(toggle))
}
