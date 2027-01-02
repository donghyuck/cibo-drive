use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebQuery {
    #[serde(default)]
    q: String,
    cards: Option<String>,
    folders: Option<String>,
    topics: Option<String>,
    related: Option<String>,
    keyword: Option<String>,
    #[serde(rename = "folderId")]
    folder: Option<Uuid>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    #[serde(default)]
    query: String,
    keyword: Option<String>,
    #[serde(rename = "folderId")]
    folder: Option<Uuid>,
    limit: Option<i64>,
    offset: Option<i64>,
}
pub(super) async fn find(
    mut a: Actor,
    q: &str,
    folder: Option<Uuid>,
    ai: bool,
    limit: Option<i64>,
    offset: i64,
    keyword: Option<String>,
) -> Result<Vec<Value>> {
    let key = keyword.map(|k| {
        k.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    });
    if key
        .as_ref()
        .is_some_and(|k| k.is_empty() || k.encode_utf16().count() > 80)
        || (q.trim().is_empty() && key.is_none())
        || q.encode_utf16().count() > 200
        || offset < 0
    {
        return Err(Error(Code::BAD_REQUEST));
    }
    let rows = sqlx::query_scalar(concat!(
        include_str!("tree.sql"),
        include_str!("search.sql")
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(ai)
    .bind(q.trim())
    .bind(folder)
    .bind(limit)
    .bind(offset)
    .bind(key)
    .fetch_all(&mut *a.tx)
    .await?;
    a.tx.commit().await?;
    Ok(rows)
}
pub async fn search(
    State(app): State<App>,
    h: HeaderMap,
    Query(q): Query<WebQuery>,
) -> Result<Json<Vec<Value>>> {
    if q.cards.as_deref() == Some("1") {
        let mut a = actor(&app, &h, false).await?;
        let topics = q.topics.as_deref() == Some("1");
        let clean = |v: String| v.split_whitespace().collect::<Vec<_>>().join(" ");
        let keyword = q.keyword.map(clean);
        let related = q.related.map(clean);
        if (keyword.is_none() && q.q.trim().is_empty())
            || q.q.encode_utf16().count() > 200
            || (related.is_some() && (!topics || keyword.is_none()))
            || keyword
                .iter()
                .chain(&related)
                .any(|k| k.is_empty() || k.encode_utf16().count() > 80)
        {
            return Err(Error(Code::BAD_REQUEST));
        }
        let rows = sqlx::query_scalar(concat!(
            include_str!("tree.sql"),
            include_str!("topic-files.sql"),
            include_str!("search-cards.sql")
        ))
        .bind(a.space)
        .bind(a.uid)
        .bind(false)
        .bind(q.folder)
        .bind(rag::enabled().then(rag::model_id))
        .bind(q.q.trim())
        .bind(keyword)
        .bind(related)
        .bind(topics)
        .bind(q.folders.as_deref() == Some("1"))
        .fetch_all(&mut *a.tx)
        .await?;
        return Ok(Json(rows));
    }
    if q.related.is_some() {
        return Err(Error(Code::BAD_REQUEST));
    }
    Ok(Json(
        find(
            actor(&app, &h, false).await?,
            &q.q,
            q.folder,
            false,
            None,
            0,
            q.keyword,
        )
        .await?,
    ))
}

pub async fn knowledge_get(State(app): State<App>, h: HeaderMap) -> Result<Code> {
    resource_actor(&app, &h, true, true).await?;
    Ok(Code::METHOD_NOT_ALLOWED)
}

pub async fn mcp(
    State(app): State<App>,
    h: HeaderMap,
    path: axum::extract::MatchedPath,
    Json(r): Json<Value>,
) -> Result<Response> {
    let knowledge = path.as_str() == "/api/knowledge-mcp";
    if !knowledge {
        if let Some(key) = header(&h, "authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| s.starts_with("demo_"))
        {
            return reviewer::mcp(&app, key, r).await;
        }
    }
    if !knowledge {
        if let Some(response) = personal::dispatch(&app, &h, &r).await? {
            return Ok(response);
        }
    }
    let mut a = resource_actor(&app, &h, true, knowledge).await?;
    let id = &r["id"];
    let error = |code: i32, message: &str| {
        Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
            .into_response()
    };
    if r["jsonrpc"] != "2.0" || !r["method"].is_string() {
        return Ok(error(-32600, "Invalid Request"));
    }
    if r.get("id").is_none() {
        return Ok(Code::ACCEPTED.into_response());
    }
    let mut tools = if knowledge || r["method"] == "tools/list" {
        records::catalog(&a)
            .into_iter()
            .cloned()
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    if !knowledge && r["method"] == "tools/list" {
        personal::team(&mut a, &mut tools).await?;
        let writable: bool =
            sqlx::query_scalar("SELECT wrt_aprv_yn FROM mcp_acs_tkn WHERE tkn_sha256=$1")
                .bind(&a.digest)
                .fetch_one(&mut *a.tx)
                .await?;
        let uuid = json!({"type":"string","format":"uuid"});
        let key = json!({"type":"string","minLength":1,"maxLength":512});
        let filename = json!({"type":"string","minLength":1,"maxLength":200});
        let sha = json!({"type":"string","pattern":"^[a-f0-9]{64}$"});
        let mut add = |name: &str, description: &str, properties: Value, required: &[&str]| {
            tools.push(json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},"annotations":{"readOnlyHint":false,"idempotentHint":false,"destructiveHint":false,"openWorldHint":false}}))
        };
        if writable {
            add("prepare_file_upload","Prepare an exact binary upload to the team drive. PUT bytes to uploadUrl with the private bearer in _meta. Never display the token.",json!({"jobId":uuid,"parentId":uuid,"name":filename,"sha256":sha,"size":{"type":"integer","minimum":0,"maximum":67108864}}),&["name","size","sha256"]);
        }
        if mybox::enabled() && a.allows(&["storage:read"]) {
            add("prepare_mybox_download","Prepare a one-time MYBOX download. Use the bearer in _meta without cookies or redirects. Never display it.",json!({"drive":uuid,"root":key,"item":key}),&["drive","root","item"]);
            if writable && a.allows(&["storage:write"]) {
                add("prepare_mybox_upload","Prepare one new MYBOX file. PUT exact bytes with the private bearer in _meta. Never display it or follow redirects.",json!({"drive":uuid,"root":key,"parent":key,"name":filename,"sha256":sha,"size":{"type":"integer","minimum":1,"maximum":16777216}}),&["drive","root","parent","name","size","sha256"]);
            }
        }
    }
    if knowledge {
        let descriptions: Value = serde_json::from_str(include_str!("knowledge.json")).unwrap();
        tools.retain_mut(|tool| {
            let name = tool["name"].as_str().unwrap_or_default();
            if name == "search_comparison_evidence" {
                return true;
            }
            if let Some(description) = descriptions.get(name) {
                tool["description"] = description.clone();
                return true;
            }
            false
        });
        if r["method"] == "tools/call" && !tools.iter().any(|t| t["name"] == r["params"]["name"]) {
            return Ok(Json(json!({"jsonrpc":"2.0","id":id,"result":{"isError":true,"content":[{"type":"text","text":"Unknown tool"}]}})).into_response());
        }
    }
    const URI: &str = "ui://cibo-drive/book-comparison-v1.html";
    const MIME: &str = "text/html;profile=mcp-app";
    let cards = !knowledge && rag::enabled();
    let method = r["method"].as_str().unwrap();
    let discovery = [
        "initialize",
        "tools/list",
        "resources/list",
        "resources/templates/list",
        "resources/read",
        "prompts/list",
    ];
    if discovery.contains(&method) {
        eprintln!("mcp discovery: {method}");
    }
    let result = match method {
        "initialize" if knowledge => {
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"cibo-knowledge","title":"Cibo Knowledge","version":"1.0.0"}})
        }
        "initialize" => {
            let mut caps = json!({"tools":{}});
            if cards {
                caps["resources"] = json!({});
            }
            json!({"protocolVersion":"2025-06-18","capabilities":caps,"serverInfo":{"name":"cibo-drive","title":"Cibo Drive","version":"1.0.0","websiteUrl":cloud_auth::origin()}})
        }
        "resources/list" if cards => {
            json!({"resources":[{"uri":URI,"name":"book-comparison","mimeType":MIME}]})
        }
        "resources/templates/list" if cards => json!({"resourceTemplates":[]}),
        "resources/read" if cards => {
            if r["params"]["uri"] != URI {
                return Ok(error(-32002, "Resource not found"));
            }
            let origin = serde_json::to_string(&cloud_auth::origin()).unwrap();
            let html = include_str!("book-cards.html")
                .replace("__CIBO_ORIGIN_JSON__", &origin.replace('<', "\\u003c"));
            json!({"contents":[{"uri":URI,"mimeType":MIME,"text":html}]})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools}),
        "tools/call"
            if !knowledge
                && matches!(
                    r["params"]["name"].as_str(),
                    Some("prepare_file_upload" | "prepare_mybox_download" | "prepare_mybox_upload")
                ) =>
        {
            let args = &r["params"]["arguments"];
            let (reply, key) = if r["params"]["name"] == "prepare_file_upload" {
                (files::issue(&mut a, args).await, "uploadToken")
            } else {
                (
                    mybox::issue(
                        &app,
                        &mut a,
                        args,
                        r["params"]["name"] == "prepare_mybox_upload",
                    )
                    .await,
                    "transferToken",
                )
            };
            match reply {
                Ok(mut data) => {
                    let token = data
                        .as_object_mut()
                        .and_then(|m| m.remove(key))
                        .ok_or(Error(Code::INTERNAL_SERVER_ERROR))?;
                    a.tx.commit().await?;
                    let mut result = content(data);
                    result["_meta"][key] = token;
                    result
                }
                Err(Error(status)) if status.is_client_error() => {
                    json!({"isError":true,"content":[{"type":"text","text":status.as_str()}]})
                }
                Err(e) => return Err(e),
            }
        }
        "tools/call" if records::handles(&a, &r["params"]["name"]) => {
            match records::call(
                &app,
                &mut a,
                r["params"]["name"].as_str().unwrap(),
                &r["params"]["arguments"],
            )
            .await
            {
                Ok(data) if r["params"]["name"] == "get_comparison_covers" => {
                    let mut result =
                        content(json!({"available":data.as_object().map_or(0,|v|v.len())}));
                    result["_meta"] = json!({"covers":data});
                    result
                }
                Ok(mut data)
                    if r["params"]["name"] == "read_mail_attachment"
                        && data["image"].is_object() =>
                {
                    let image = data.as_object_mut().unwrap().remove("image").unwrap();
                    let mut result = content(data);
                    result["content"].as_array_mut().unwrap().push(image);
                    result
                }
                Ok(data) => content(data),
                Err(Error(status)) if status.is_client_error() => {
                    json!({"isError":true,"content":[{"type":"text","text":status.as_str()}]})
                }
                Err(e) => return Err(e),
            }
        }
        "tools/call" if r["params"]["name"] == "list_document_types" => {
            let types: Vec<Value> = sqlx::query_scalar(include_str!("types.sql"))
                .fetch_all(&mut *a.tx)
                .await?;
            content(json!({"types":types}))
        }
        "tools/call" if r["params"]["name"] == "search_document_notes" => {
            let Ok(args) = serde_json::from_value::<Notes>(r["params"]["arguments"].clone()) else {
                return Ok(error(-32602, "Invalid params"));
            };
            let limit = args.limit.unwrap_or(5);
            let q = args.query.trim();
            if !(1..=10).contains(&limit)
                || q.encode_utf16().count() > 200
                || (q.is_empty() && args.file_id.is_none())
            {
                return Ok(error(-32602, "Invalid params"));
            }
            let rows: Vec<Value> =
                sqlx::query_scalar(concat!(include_str!("tree.sql"), include_str!("notes.sql")))
                    .bind(a.space)
                    .bind(a.uid)
                    .bind(true)
                    .bind(q)
                    .bind(args.file_id)
                    .bind(args.folder_id)
                    .bind(limit)
                    .bind(cloud_auth::origin())
                    .fetch_all(&mut *a.tx)
                    .await?;
            content(json!({"results":rows}))
        }
        "tools/call" if r["params"]["name"] == "list_folder" => {
            let Ok(args) = serde_json::from_value::<Folder>(r["params"]["arguments"].clone())
            else {
                return Ok(error(-32602, "Invalid params"));
            };
            let limit = args.limit.unwrap_or(30);
            let offset = args.offset.unwrap_or(0);
            if !(1..=100).contains(&limit) || !(0..=2147483547).contains(&offset) {
                return Ok(error(-32602, "Invalid params"));
            }
            let row: Option<Value> = sqlx::query_scalar(concat!(
                include_str!("tree.sql"),
                include_str!("folder.sql")
            ))
            .bind(a.space)
            .bind(a.uid)
            .bind(true)
            .bind(args.folder_id)
            .bind(limit + 1)
            .bind(offset)
            .fetch_optional(&mut *a.tx)
            .await?;
            let Some(mut result) = row else {
                return Ok(error(-32602, "Folder not found"));
            };
            let entries = result["entries"]
                .as_array_mut()
                .ok_or(Error(Code::INTERNAL_SERVER_ERROR))?;
            let next = (entries.len() > limit as usize).then_some(offset + limit);
            entries.truncate(limit as usize);
            result["nextOffset"] = json!(next);
            content(result)
        }
        "tools/call" if r["params"]["name"] == "search_files" => {
            let Ok(args) = serde_json::from_value::<Args>(r["params"]["arguments"].clone()) else {
                return Ok(error(-32602, "Invalid params"));
            };
            let limit = args.limit.unwrap_or(30);
            let offset = args.offset.unwrap_or(0);
            if !(1..=100).contains(&limit)
                || !(0..=1000000).contains(&offset)
                || (args.query.trim().is_empty()
                    && args.keyword.as_ref().is_none_or(|k| k.trim().is_empty()))
                || args
                    .keyword
                    .as_ref()
                    .is_some_and(|k| k.trim().is_empty() || k.trim().encode_utf16().count() > 80)
                || args.query.encode_utf16().count() > 200
            {
                return Ok(error(-32602, "Invalid params"));
            }
            let mut entries = find(
                a,
                &args.query,
                args.folder,
                true,
                Some(limit + 1),
                offset,
                args.keyword,
            )
            .await?;
            let next = (entries.len() > limit as usize).then_some(offset + limit);
            entries.truncate(limit as usize);
            let page = json!({"entries":entries,"nextOffset":next});
            json!({"content":[{"type":"text","text":page.to_string()}],"structuredContent":page})
        }
        "tools/call" => return Ok(error(-32602, "Unknown tool")),
        _ => return Ok(error(-32601, "Method not found")),
    };
    Ok(Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response())
}

fn content(data: Value) -> Value {
    json!({"content":[{"type":"text","text":data.to_string()}],"structuredContent":data})
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Notes {
    #[serde(default)]
    query: String,
    file_id: Option<Uuid>,
    folder_id: Option<Uuid>,
    limit: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Folder {
    folder_id: Option<Uuid>,
    limit: Option<i64>,
    offset: Option<i64>,
}
