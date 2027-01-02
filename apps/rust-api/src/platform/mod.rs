pub(crate) mod cloud_auth;
pub(crate) mod runtime;
pub(crate) mod session;
pub(crate) mod state;
pub(crate) mod statements;
pub(crate) mod storage;

use super::*;

#[derive(Debug)]
pub(super) struct Error(pub(super) Code);
pub(super) type Result<T> = std::result::Result<T, Error>;
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.0.canonical_reason()}))).into_response()
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => Error(Code::NOT_FOUND),
            sqlx::Error::Database(ref d) if d.is_unique_violation() => Error(Code::CONFLICT),
            _ => {
                eprintln!("database operation failed: {e}");
                Error(Code::INTERNAL_SERVER_ERROR)
            }
        }
    }
}
impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Error(Code::INTERNAL_SERVER_ERROR)
    }
}
impl From<reqwest::Error> for Error {
    fn from(_: reqwest::Error) -> Self {
        Error(Code::BAD_GATEWAY)
    }
}
