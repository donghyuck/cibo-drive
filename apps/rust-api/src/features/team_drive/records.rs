use crate::*;
use std::sync::OnceLock;

impl Actor {
    pub fn allows(&self, required: &[&str]) -> bool {
        self.scopes
            .as_ref()
            .is_none_or(|s| required.iter().all(|r| s.iter().any(|g| g == r)))
    }
}
fn visible(a: &Actor, name: &str) -> bool {
    match name {
        "send_approved_mail" => a.allows(&["mail:read", "mail:draft", "mail:send"]),
        "prepare_google_svn_commit" | "approve_google_svn_commit" => {
            a.allows(&["repository:read", "repository:write", "storage:read"])
        }
        "review_google_svn_changes" | "get_google_svn_commit_status" => {
            a.allows(&["repository:read", "storage:read"])
        }
        "prepare_mail_draft" | "get_mail_draft_status" => a.allows(&["mail:read", "mail:draft"]),
        "get_comparison_covers"
        | "compare_documents"
        | "search_comparison_evidence"
        | "search_passages" => rag::enabled(),
        "list_mail_folders"
        | "search_mail"
        | "read_mail"
        | "read_mail_attachment"
        | "list_mail_accounts" => a.allows(&["mail:read"]),
        "read_gitlab_project" | "inspect_gitlab_ci" | "list_gitlab_projects" => {
            a.allows(&["repository:read"])
        }
        "search_label_evidence" | "get_label_context" | "list_google_svn_bindings" => {
            a.allows(&["repository:read", "storage:read"])
        }
        _ => true,
    }
}
pub fn catalog(a: &Actor) -> Vec<&'static Value> {
    static TOOLS: OnceLock<Vec<Value>> = OnceLock::new();
    TOOLS
        .get_or_init(|| serde_json::from_str(include_str!("../../catalog.json")).unwrap())
        .iter()
        .filter(|t| visible(a, t["name"].as_str().unwrap()))
        .collect()
}
pub fn handles(a: &Actor, name: &Value) -> bool {
    let Some(n) = name.as_str() else { return false };
    visible(a, n)
        && matches!(
            n,
            "get_comparison_covers"
                | "compare_documents"
                | "search_comparison_evidence"
                | "send_approved_mail"
                | "review_google_svn_changes"
                | "prepare_google_svn_commit"
                | "approve_google_svn_commit"
                | "get_google_svn_commit_status"
                | "list_mail_folders"
                | "search_mail"
                | "read_mail"
                | "read_mail_attachment"
                | "read_gitlab_project"
                | "inspect_gitlab_ci"
                | "get_label_context"
                | "search_label_evidence"
                | "prepare_mail_draft"
                | "get_mail_draft_status"
                | "search_passages"
                | "connection_status"
                | "list_mail_accounts"
                | "list_gitlab_projects"
                | "list_google_svn_bindings"
                | "list_file_versions"
                | "get_file_metadata"
                | "read_file_text"
                | "get_workspace_permissions"
        )
}
pub fn id(v: &Value) -> Result<Uuid> {
    v.as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(Error(Code::BAD_REQUEST))
}
pub async fn versions(a: &mut Actor, file: Uuid, ai: bool) -> Result<Value> {
    let rows: Vec<Value> = sqlx::query_scalar(include_str!("sql/versions.sql"))
        .bind(file)
        .bind(a.space)
        .bind(ai)
        .fetch_all(&mut *a.tx)
        .await?;
    let head = rows.first().ok_or(Error(Code::NOT_FOUND))?;
    Ok(json!({"fileId":file,"currentRevision":head["revision"],"versions":rows}))
}
pub async fn mail(a: &mut Actor, ai: bool) -> Result<Value> {
    let rows: Vec<Value> = sqlx::query_scalar(include_str!("sql/accounts.sql"))
        .bind(a.uid)
        .bind(ai)
        .bind(&a.digest)
        .bind(a.allows(&["mail:draft"]))
        .bind(a.allows(&["mail:draft", "mail:send"]))
        .fetch_all(&mut *a.tx)
        .await?;
    Ok(json!({"connections":rows}))
}
pub async fn projects(a: &mut Actor, ai: bool) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar(include_str!("sql/projects.sql"))
        .bind(a.uid)
        .bind(a.space)
        .bind(ai)
        .fetch_all(&mut *a.tx)
        .await?)
}
pub async fn call(app: &Server, a: &mut Actor, n: &str, args: &Value) -> Result<Value> {
    match n {
        "get_label_context" | "search_label_evidence" => {
            labels::query(app, a, args, n == "search_label_evidence").await
        }
        "prepare_mail_draft" => draft::prepare(app, a, args, true).await,
        "get_mail_draft_status" => draft::status(app, a, id(&args["id"])?).await,
        "compare_documents" => books::compare(app, a, args, true).await,
        "get_comparison_covers" => books::covers(a, args).await,
        "search_comparison_evidence" => books::evidence(app, a, args).await,
        "search_passages" => rag::search(app, a, args, true).await,
        "list_file_versions" => versions(a, id(&args["fileId"])?, true).await,
        "list_mail_accounts" => mail(a, true).await,
        "list_mail_folders" | "search_mail" | "read_mail" | "read_mail_attachment" => {
            mailbox::call(a, args, n, true).await
        }
        "review_google_svn_changes"
        | "prepare_google_svn_commit"
        | "approve_google_svn_commit"
        | "get_google_svn_commit_status" => svn::call(app, a, n, args).await,
        "send_approved_mail" => draft::send(app, a, args).await,
        "read_gitlab_project" => gitlab::read(app, a, args, true).await,
        "inspect_gitlab_ci" => gitlab::inspect(app, a, args).await,
        "list_gitlab_projects" => Ok(json!({"projects":projects(a,true).await?})),
        "list_google_svn_bindings" => {
            let rows:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('bindingId',b.id,'folderAtGrant',b.mcp_review_label,'svnDirectory',b.directory)
                FROM personal_drive_connection d JOIN google_svn_binding b ON b.drive_id=d.id
                JOIN personal_svn_connection s ON s.id=b.svn_id AND s.account_id=d.account_id
                WHERE d.account_id=$1 AND d.provider='google' AND b.mcp_review_label IS NOT NULL
                AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id))) ORDER BY b.id")
                .bind(a.uid).fetch_all(&mut *a.tx).await?;
            Ok(json!({"bindings":rows}))
        }
        "connection_status" => {
            let (files,ready,pending,failed):(i64,i64,i64,i64)=sqlx::query_as(concat!(include_str!("../../platform/sql/tree.sql")," SELECT count(*),
                count(*) FILTER(WHERE t.idx_stts_cd='ready' AND t.idx_mdl_nm=$4 AND jsonb_array_length(t.srch_sctn_list)>0),
                count(*) FILTER(WHERE t.prcs_stts_cd IS NULL OR t.prcs_stts_cd='processing' OR (t.prcs_stts_cd='ready' AND (t.idx_stts_cd='pending' OR t.idx_mdl_nm IS DISTINCT FROM $4))),
                count(*) FILTER(WHERE t.idx_stts_cd='failed' OR t.prcs_stts_cd='failed') FROM tree LEFT JOIN doc_artcl_txt t USING(artcl_idntfr) WHERE s3_objt_key IS NOT NULL"))
                .bind(a.space).bind(a.uid).bind(true).bind(rag::model_id()).fetch_one(&mut *a.tx).await?;
            let (state, action) = if !rag::enabled() {
                ("disabled", "서버에 임베딩 모델을 설정하세요.")
            } else if ready > 0 {
                ("ready", "search_passages에 질문을 입력하세요.")
            } else if failed > 0 {
                ("failed", "추출·색인 실패 파일을 확인하세요.")
            } else if pending > 0 {
                ("building", "색인이 진행 중입니다. 잠시 후 다시 확인하세요.")
            } else {
                ("empty", "읽을 수 있는 문서를 업로드하세요.")
            };
            Ok(
                json!({"authenticated":true,"context":"team","originalDownloadGranted":a.originals,"grantedServiceScopes":a.scopes,
              "mailTools":a.allows(&["mail:read"]),"gitlabTools":a.allows(&["repository:read"]),
              "services":{"mailDraft":a.allows(&["mail:read","mail:draft"]),"mailSend":a.allows(&["mail:read","mail:draft","mail:send"]),
              "storageRead":a.allows(&["storage:read"]),"svnReview":a.allows(&["repository:read","storage:read"]),
              "svnProposal":a.allows(&["repository:read","repository:write","storage:read"])},
              "files":files,"readyFiles":if rag::enabled(){ready}else{0},"searchStatus":state,"nextAction":action}),
            )
        }
        "get_workspace_permissions" => {
            if let Some(item) = args.get("itemId") {
                let item = id(item)?;
                let row: Value = sqlx::query_scalar(concat!(
                    include_str!("../../platform/sql/tree.sql"),
                    include_str!("sql/permissions.sql")
                ))
                .bind(a.space)
                .bind(a.uid)
                .bind(true)
                .bind(item)
                .bind(&a.digest)
                .fetch_one(&mut *a.tx)
                .await?;
                Ok(
                    json!({"id":item,"name":row["name"],"folder":row["key"].is_null(),"canReadOriginal":row["original_ok"],
                  "canCreate":row["key"].is_null()&&row["create_ok"]==true,"canUpdate":row["update_ok"],"canDelete":row["delete_ok"]}),
                )
            } else {
                let mut rows:Vec<Value>=sqlx::query_scalar(concat!(include_str!("../../platform/sql/tree.sql")," SELECT jsonb_build_object('id',a.artcl_idntfr,'path',a.path,'storage',s.display_name) FROM tree a JOIN ai_folder_policy p ON p.folder_id=a.artcl_idntfr AND p.space_id=$1 AND p.mode='work' JOIN object_storage s ON s.storage_id=a.storage_id ORDER BY a.path LIMIT 101"))
                    .bind(a.space).bind(a.uid).bind(true).fetch_all(&mut *a.tx).await?;
                let more = rows.len() > 100;
                rows.truncate(100);
                Ok(
                    json!({"workFolders":rows,"more":more,"notice":"각 대상의 실제 권한은 itemId로 확인하세요."}),
                )
            }
        }
        "get_file_metadata" => metadata(app, a, id(&args["fileId"])?).await,
        "read_file_text" => text(a, id(&args["fileId"])?, args, true).await,
        _ => Err(Error(Code::NOT_FOUND)),
    }
}

async fn metadata(app: &Server, a: &mut Actor, file: Uuid) -> Result<Value> {
    let (mut v, key, store): (Value, Uuid, i32) = sqlx::query_as(concat!(
        include_str!("../../platform/sql/tree.sql"),
        include_str!("sql/metadata.sql")
    ))
    .bind(a.space)
    .bind(a.uid)
    .bind(true)
    .bind(file)
    .fetch_one(&mut *a.tx)
    .await?;
    let key = key.to_string();
    let target = storage::route(app, a, store).await?;
    let url = target
        .bucket
        .head_object(Some(&target.credentials), &key)
        .sign(Duration::from_secs(60));
    let head = app.http.head(url).send().await?.error_for_status()?;
    let size = header(head.headers(), "content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .ok_or(Error(Code::BAD_GATEWAY))?;
    v["size"] = json!(size);
    v["downloadUrl"] = json!(format!("{}/api/files/{file}", cloud_auth::origin()));
    Ok(v)
}

pub fn citation(name: &str, s: &Value) -> String {
    let start = s["start"].as_i64().unwrap_or(0);
    let end = s["end"].as_i64().unwrap_or(0);
    if start < 1 {
        return "원문".into();
    }
    let range = if end > start {
        format!("{start}–{end}")
    } else {
        start.to_string()
    };
    match s["unit"].as_str() {
        Some("page") if name.ends_with(".pptx") => format!("슬라이드 {range}"),
        Some("page") => format!("{range}쪽"),
        Some("chapter") => format!("전자책 구간 {range}"),
        Some("paragraph") => format!("문단 {range}"),
        Some("line") => format!("줄 {range}"),
        _ => "원문".into(),
    }
}
pub async fn text(a: &mut Actor, file: Uuid, args: &Value, ai: bool) -> Result<Value> {
    let bad = || Error(Code::BAD_REQUEST);
    let number = |key: &str, default: i64| {
        args.get(key)
            .map_or(Some(default), Value::as_i64)
            .ok_or_else(bad)
    };
    let offset = number("offset", 0)?;
    let limit = number("limit", if ai { 3 } else { 10 })?;
    if !(0..=8192).contains(&offset) || !(1..=10).contains(&limit) {
        return Err(bad());
    }
    let range = &args["range"];
    let (unit, start, end) = if range.is_null() {
        (None, 0, 0)
    } else {
        let u = range["unit"].as_str().ok_or_else(bad)?;
        let start = range["start"].as_i64().ok_or_else(bad)?;
        let end = range["end"].as_i64().ok_or_else(bad)?;
        if !matches!(u, "page" | "chapter") || start < 1 || end < start || end > i32::MAX as i64 {
            return Err(bad());
        }
        (Some(u), start as i32, end as i32)
    };
    let mut page: Value = sqlx::query_scalar(include_str!("sql/text.sql"))
        .bind(file)
        .bind(a.space)
        .bind(ai)
        .bind(offset as i32)
        .bind(limit as i32)
        .bind(unit)
        .bind(start)
        .bind(end)
        .fetch_one(&mut *a.tx)
        .await?;
    if !ai {
        return Ok(page);
    }
    if args
        .get("expectedRevision")
        .is_some_and(|v| v != &page["revision"])
    {
        return Err(Error(Code::CONFLICT));
    }
    let segments = page["segments"].as_array().ok_or_else(bad)?;
    let count = segments.len();
    let remaining = (page["total"].as_i64().unwrap_or(0) - offset - count as i64).max(0);
    let first = page["firstSegment"].as_i64().unwrap_or(0) + offset;
    let rev = page["revision"].as_i64().unwrap_or(0);
    let name = page["name"].as_str().unwrap_or("").to_lowercase();
    let reader = name.ends_with(".pdf") || name.ends_with(".md");
    let mut urls = vec![];
    let mut links = vec![];
    for (i, s) in segments.iter().enumerate() {
        let len = s["text"].as_str().unwrap_or("").chars().count();
        let mut url = format!(
            "{}/?file={file}&segment={}&offset=0&length={len}",
            cloud_auth::origin(),
            first + i as i64
        );
        if rev != 0 || reader {
            url.push_str(&format!("&revision={rev}"));
        }
        if reader {
            url.push_str("&read=1");
        }
        links.push(format!("[{}]({url})", citation(&name, s)));
        urls.push(url);
    }
    let span = if count == 0 {
        Value::Null
    } else {
        json!({"unit":segments[0]["unit"],"start":segments[0]["start"],"end":segments[count-1]["end"]})
    };
    page["nextAction"] = json!(match page["status"].as_str() {
        Some("unindexed") =>
            Some("이 엑셀의 본문 색인이 없습니다. 관리자가 대상 파일을 재처리해야 합니다."),
        Some("processing") => Some("본문 추출 후 다시 시도하세요."),
        Some("failed") => Some("웹에서 본문 추출 상태를 확인하세요."),
        _ if count == 0 => Some("추출된 본문과 요청 범위·offset을 확인하세요."),
        _ if remaining > 0 => Some("동일한 범위와 nextOffset으로 이어 읽으세요."),
        _ => None,
    });
    page["range"] = range.clone();
    page["readCount"] = json!(count);
    page["remaining"] = json!(remaining);
    page["readSpan"] = span;
    page["citations"] = json!(urls);
    page["citationMarkdown"] = json!(links);
    Ok(page)
}

#[test]
fn embedded_catalog_has_unique_tools_with_input_schemas() {
    let tools: Vec<Value> = serde_json::from_str(include_str!("../../catalog.json")).unwrap();
    let mut names = std::collections::HashSet::new();
    for tool in &tools {
        let name = tool["name"].as_str().unwrap();
        assert!(!name.trim().is_empty() && names.insert(name));
        assert!(!tool["description"].as_str().unwrap().trim().is_empty());
        assert_eq!(tool["inputSchema"]["type"], "object");
    }
    assert!(names.contains("search_document_notes"));
}
