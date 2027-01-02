//! Google Sign-In for a pre-enrolled active account in the isolated database.
//! Test assertions and loopback signing keys are disabled for HTTPS origins.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};

#[derive(Deserialize)]
pub struct Login {
    #[serde(default)]
    credential: Value,
}

fn local() -> bool {
    cloud_auth::origin() == ORIGIN && env::var_os("CIBO_DRIVE_ORIGIN").is_none()
}
pub fn client_id() -> String {
    if local() {
        "test".into()
    } else {
        env::var("GOOGLE_CLIENT_ID").unwrap_or_default()
    }
}
pub fn master() -> String {
    if local() {
        "admin".into()
    } else {
        env::var("CIBO_MASTER_GOOGLE_SUB").unwrap_or_default()
    }
}
fn invalid() -> Error {
    Error(Code::UNAUTHORIZED)
}
fn decode(s: &str) -> Result<Vec<u8>> {
    B64.decode(s).map_err(|_| invalid())
}
#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: String,
    crit: Option<Vec<String>>,
}
#[derive(Deserialize)]
struct Identity {
    iss: String,
    sub: String,
    aud: String,
    azp: Option<String>,
    exp: i64,
    iat: i64,
    nbf: Option<i64>,
    email: String,
    email_verified: bool,
}

async fn verify(app: &Server, token: &str) -> Result<String> {
    let client = client_id();
    if local() {
        if env::var("CIBO_TEST_ASSERTION").is_ok_and(|v| v.len() == 64 && v == token) {
            return Ok("member".into());
        }
        if !cloud_auth::enabled(cloud_auth::GOOGLE) || env::var_os("CIBO_DRIVE_TEST_PORT").is_none()
        {
            return Err(invalid());
        }
    } else if client.is_empty()
        || cloud_auth::origin() == ORIGIN
        || env::var_os("CIBO_DRIVE_TEST_PORT").is_some()
    {
        return Err(Error(Code::SERVICE_UNAVAILABLE));
    }
    if token.len() > 16384 {
        return Err(invalid());
    }
    let (message, signature) = token.rsplit_once('.').ok_or_else(invalid)?;
    let (head, body) = message.split_once('.').ok_or_else(invalid)?;
    let header: Header = serde_json::from_slice(&decode(head)?).map_err(|_| invalid())?;
    if header.alg != "RS256"
        || header.kid.is_empty()
        || header.kid.len() > 256
        || header.crit.is_some()
    {
        return Err(invalid());
    }
    let signature = decode(signature)?;
    let payload = decode(body)?;
    let url = cloud_auth::endpoint("https://www.googleapis.com/oauth2/v3/certs");
    let keys = cloud_auth::request(app.http.get(url).timeout(Duration::from_secs(5))).await?;
    let k = keys["keys"]
        .as_array()
        .and_then(|keys| {
            keys.iter().find(|k| {
                k["kid"] == header.kid
                    && k["kty"] == "RSA"
                    && k["use"] == "sig"
                    && k["alg"] == "RS256"
            })
        })
        .ok_or_else(invalid)?;
    let key = RsaPublicKeyComponents {
        n: decode(k["n"].as_str().ok_or_else(invalid)?)?,
        e: decode(k["e"].as_str().ok_or_else(invalid)?)?,
    };
    key.verify(&RSA_PKCS1_2048_8192_SHA256, message.as_bytes(), &signature)
        .map_err(|_| invalid())?;
    let c: Identity = serde_json::from_slice(&payload).map_err(|_| invalid())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_secs() as i64;
    if !matches!(
        c.iss.as_str(),
        "accounts.google.com" | "https://accounts.google.com"
    ) || c.aud != client
        || c.azp.as_ref().is_some_and(|s| s != &client)
        || c.iat > now + 60
        || c.exp <= now
        || c.iat >= c.exp
        || c.exp.saturating_sub(c.iat) > 86400
        || c.nbf.is_some_and(|n| n > now)
        || c.sub.is_empty()
        || c.sub.len() > 255
        || !c.email_verified
        || c.email.is_empty()
    {
        return Err(invalid());
    }
    if local() && c.sub != "member" {
        return Err(invalid());
    }
    Ok(c.sub)
}
pub async fn login(State(app): State<App>, Json(input): Json<Login>) -> Result<Response> {
    let credential = input.credential.as_str().ok_or_else(cloud_auth::bad)?;
    let subject = verify(&app, credential).await?;
    let token = cloud_auth::nonce();
    let inserted=sqlx::query("INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr,prfl_img_url)
 SELECT $1,a.acnt_idntfr,now()+interval '8 hours',m.doc_space_idntfr,a.prfl_img_url FROM user_acnt a
 LEFT JOIN doc_space_acs_authrt m ON a.acnt_idntfr=m.acnt_idntfr AND m.default_yn
 WHERE a.oidc_issuer='https://accounts.google.com' AND a.oidc_subject=$2 AND a.acnt_stts_cd='active' AND a.withdraw_until IS NULL")
 .bind(hash(&token)).bind(subject).execute(&app.pool).await?;
    if inserted.rows_affected() != 1 {
        return Err(Error(Code::FORBIDDEN));
    }
    let secure = if local() { "" } else { "; Secure" };
    let cookie = format!(
        "cibo_session={token}; Max-Age=28800; Path=/api; HttpOnly; SameSite=Strict{secure}"
    );
    Ok((Code::NO_CONTENT, [("set-cookie", cookie)]).into_response())
}
