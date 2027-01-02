use crate::{Actor, Deserialize, Result, Uuid, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Notes {
    #[serde(default)]
    query: String,
    file_id: Option<Uuid>,
    folder_id: Option<Uuid>,
    limit: Option<i64>,
}

pub(crate) async fn search(a: &mut Actor, arguments: &Value) -> Result<Option<Vec<Value>>> {
    let Ok(args) = serde_json::from_value::<Notes>(arguments.clone()) else {
        return Ok(None);
    };
    let limit = args.limit.unwrap_or(5);
    let q = args.query.trim();
    if !(1..=10).contains(&limit)
        || q.encode_utf16().count() > 200
        || (q.is_empty() && args.file_id.is_none())
    {
        return Ok(None);
    }
    super::service::search(a, q, args.file_id, args.folder_id, limit)
        .await
        .map(Some)
}
