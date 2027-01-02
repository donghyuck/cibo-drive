use super::*;

pub(crate) const ORIGIN: &str = "http://127.0.0.1:3000";
pub(crate) type Tx = Transaction<'static, Postgres>;
pub(crate) type App = Arc<Server>;
pub(crate) struct Server {
    pub(crate) demo: reviewer::Store,
    pub(crate) drafts: draft::Store,
    pub(crate) proposals: svn::Store,
    pub(crate) pool: PgPool,
    pub(crate) http: reqwest::Client,
    pub(crate) primary: Arc<storage::Target>,
    pub(crate) uploads: Semaphore,
    pub(crate) capacity: Semaphore,
}

pub(crate) struct Actor {
    pub(crate) uid: Uuid,
    pub(crate) space: i32,
    pub(crate) tx: Tx,
    pub(crate) digest: String,
    pub(crate) scopes: Option<Vec<String>>,
    pub(crate) originals: bool,
}
