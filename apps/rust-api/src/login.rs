//! The isolated runner supplies a random assertion for its already-enrolled member.
//! No provider callbacks, account provisioning or administrative logins are exposed.
use super::*;

#[derive(Deserialize)]
pub struct Login {
    credential: String,
}

pub async fn login(State(app): State<App>, Json(input): Json<Login>) -> Result<Response> {
    let expected = var("CIBO_TEST_ASSERTION");
    if expected.len() != 64 || input.credential != expected {
        return Err(Error(Code::UNAUTHORIZED));
    }
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let inserted = sqlx::query(
        "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr)
         SELECT $1,a.acnt_idntfr,now()+interval '8 hours',m.doc_space_idntfr
         FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr)
         WHERE a.oidc_issuer='https://accounts.google.com' AND a.oidc_subject='member'
         AND a.acnt_stts_cd='active' AND a.withdraw_until IS NULL AND m.default_yn",
    )
    .bind(hash(&token))
    .execute(&app.pool)
    .await?;
    if inserted.rows_affected() != 1 {
        return Err(Error(Code::FORBIDDEN));
    }
    let cookie =
        format!("cibo_session={token}; Max-Age=28800; Path=/api; HttpOnly; SameSite=Strict");
    Ok((Code::NO_CONTENT, [("set-cookie", cookie)]).into_response())
}
