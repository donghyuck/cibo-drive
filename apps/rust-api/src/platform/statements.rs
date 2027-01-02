//! Heterogeneous, ordered PostgreSQL arguments. The count is checked at
//! compile time, including long lists of filters for search and comparison.
//! SQL text, execution, and result types belong to the feature repository.
use sqlx::postgres::PgArguments;

pub(crate) struct Params<const N: usize>(pub(crate) PgArguments);

macro_rules! params {
    ($($value:expr),+ $(,)?) => {{
        const COUNT: usize = [$(stringify!($value)),+].len();
        let mut args = sqlx::postgres::PgArguments::default();
        $(
            sqlx::Arguments::add(&mut args, $value).map_err(sqlx::Error::Encode)?;
        )+
        $crate::platform::statements::Params::<COUNT>(args)
    }};
}
pub(crate) use params;

#[cfg(test)]
mod tests {
    use sqlx::Arguments;

    #[test]
    fn mixed_parameters_bind_once_in_order() -> sqlx::Result<()> {
        let mut values = [1i32, 2].into_iter();
        let params: super::Params<4> = params!(values.next(), "abc", values.next(), true);
        assert_eq!(params.0.len(), 4);
        assert_eq!(values.next(), None);
        Ok(())
    }
}
