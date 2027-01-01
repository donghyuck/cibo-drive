// One immutable operation ID per approval. Verification never submits work.
use super::*;
use std::process::Stdio;
use tokio::{io::AsyncReadExt, process::Command};

fn path(login: &Login, dir: &str, relative: &str) -> Result<String> {
    let mut url = target(&login.address)?;
    repositories::allowed(&url.origin().ascii_serialization(), "SVN_COMMIT")?;
    for p in [dir, relative] {
        if p.is_empty() {
            continue;
        }
        for piece in p.split('/') {
            if piece.is_empty() || piece.contains(['%', '@']) || piece.len() > 255 {
                return Err(bad());
            }
            decode(piece)?;
            url.path_segments_mut()
                .map_err(|_| bad())?
                .pop_if_empty()
                .push(piece);
        }
    }
    Ok(url.to_string())
}

async fn run(
    login: &Login,
    dir: &tempfile::TempDir,
    binary: &str,
    args: &[String],
    max: u64,
) -> Result<Vec<u8>> {
    if env::var_os("CIBO_FIXTURE").is_some()
        || login.username.is_empty()
        || login.username.contains(['\n', '\r'])
        || login.password.contains(['\n', '\r'])
    {
        return Err(denied());
    }
    let mut child = Command::new(binary)
        .env_clear()
        .env("LANG", "C.UTF-8")
        .env("HOME", dir.path())
        .current_dir(dir.path())
        .arg("--config-dir")
        .arg(dir.path())
        .args([
            "--non-interactive",
            "--no-auth-cache",
            "--username",
            &login.username,
            "--password-from-stdin",
        ])
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| upstream())?;
    timeout(Duration::from_secs(90), async {
        let mut stdin = child.stdin.take().ok_or_else(upstream)?;
        stdin.write_all(login.password.as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        drop(stdin);
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .ok_or_else(upstream)?
            .take(max + 1)
            .read_to_end(&mut output)
            .await?;
        if output.len() as u64 > max || !child.wait().await?.success() {
            return Err(upstream());
        }
        Ok(output)
    })
    .await
    .map_err(|_| upstream())?
}

pub(super) async fn submit(
    login: &Login,
    dir: &str,
    id: Uuid,
    revision: i64,
    message: &str,
    changes: &[Value],
    files: &HashMap<Uuid, Vec<u8>>,
) -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut args = vec![
        "-r".into(),
        revision.to_string(),
        "-m".into(),
        message.into(),
        "--with-revprop".into(),
        format!("cibo:operation-id={id}"),
    ];
    let mut ordered: Vec<_> = changes.iter().collect();
    ordered.sort_by_key(|c| c["path"].as_str().map(str::len));
    for c in ordered {
        let dest = path(login, dir, c["path"].as_str().ok_or_else(bad)?)?;
        match c["action"].as_str() {
            Some("add") if c["folder"] == true => args.extend(["mkdir".into(), dest.clone()]),
            Some("delete") if c["group"] == c["id"] => args.extend(["rm".into(), dest.clone()]),
            Some("move" | "rename") if c["group"] == c["id"] => args.extend([
                "mv".into(),
                path(login, dir, c["from"].as_str().ok_or_else(bad)?)?,
                dest.clone(),
            ]),
            Some("add" | "delete" | "move" | "rename" | "modify") => {}
            _ => return Err(bad()),
        }
        if c["put"] == true {
            let file = records::id(&c["id"])?;
            let bytes = files.get(&file).ok_or_else(conflict)?;
            if format!("{:x}", Sha256::digest(bytes)) != c["hash"] {
                return Err(conflict());
            }
            tokio::fs::write(tmp.path().join(file.to_string()), bytes).await?;
            args.extend(["put".into(), file.to_string(), dest]);
        }
    }
    if args.len() == 6 {
        return Err(conflict());
    }
    run(login, &tmp, "/usr/bin/svnmucc", &args, 65536).await?;
    Ok(())
}
#[derive(Deserialize)]
struct Log {
    #[serde(rename = "logentry", default)]
    entries: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "@revision")]
    revision: i64,
    author: Option<String>,
    revprops: Option<Props>,
}
#[derive(Deserialize)]
struct Props {
    #[serde(rename = "property", default)]
    properties: Vec<Prop>,
}
#[derive(Deserialize)]
struct Prop {
    #[serde(rename = "@name")]
    name: String,
    #[serde(rename = "$text", default)]
    value: String,
}

fn receipt(xml: &[u8], id: Uuid, user: &str) -> Result<Option<i64>> {
    let log: Log = quick_xml::de::from_reader(xml).map_err(|_| upstream())?;
    let key = id.to_string();
    let mut found = None;
    for e in log.entries {
        if e.author.as_deref() == Some(user)
            && e.revprops.is_some_and(|p| {
                p.properties
                    .iter()
                    .any(|v| v.name == "cibo:operation-id" && v.value == key)
            })
            && found.replace(e.revision).is_some()
        {
            return Err(conflict());
        }
    }
    Ok(found)
}

pub(super) async fn verify(
    login: &Login,
    dir: &str,
    id: Uuid,
    base: i64,
    changes: &[Value],
) -> Result<Option<i64>> {
    let tmp = tempfile::tempdir()?;
    let root = path(login, dir, "")?;
    let data = run(
        login,
        &tmp,
        "/usr/bin/svn",
        &[
            "log".into(),
            "--xml".into(),
            "--with-all-revprops".into(),
            "-r".into(),
            format!("{base}:HEAD"),
            root,
        ],
        4194304,
    )
    .await?;
    let Some(rev) = receipt(&data, id, &login.username)? else {
        return Ok(None);
    };
    if rev <= base {
        return Err(conflict());
    }
    for c in changes {
        if c["action"] == "delete" || c["folder"] == true {
            continue;
        }
        let url = path(login, dir, c["path"].as_str().ok_or_else(conflict)?)?;
        let data = run(
            login,
            &tmp,
            "/usr/bin/svn",
            &[
                "cat".into(),
                "-r".into(),
                rev.to_string(),
                format!("{url}@{rev}"),
            ],
            16777216,
        )
        .await?;
        if format!("{:x}", Sha256::digest(&data)) != c["hash"] {
            return Err(conflict());
        }
    }
    Ok(Some(rev))
}

#[test]
fn bind_receipt_to_operation_and_author() {
    let id = Uuid::new_v4();
    let one = format!(
        r#"<logentry revision="14"><author>test</author><revprops><property name="cibo:operation-id">{id}</property></revprops></logentry>"#
    );
    let doc = format!("<log>{one}</log>");
    assert_eq!(receipt(doc.as_bytes(), id, "test").ok(), Some(Some(14)));
    assert_eq!(receipt(doc.as_bytes(), id, "another").ok(), Some(None));
    assert!(receipt(format!("<log>{one}{one}</log>").as_bytes(), id, "test").is_err());
}
