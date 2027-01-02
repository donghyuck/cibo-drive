//! SQLx statement types for queries whose bindings depend on service input.
use sqlx::{
    postgres::PgArguments,
    query::{Query, QueryAs, QueryScalar},
    Postgres,
};
pub(crate) type Statement<'q> = Query<'q, Postgres, PgArguments>;
pub(crate) type Rows<'q, T> = QueryAs<'q, Postgres, T, PgArguments>;
pub(crate) type Scalar<'q, T> = QueryScalar<'q, Postgres, T, PgArguments>;
