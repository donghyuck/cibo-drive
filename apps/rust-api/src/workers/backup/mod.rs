// The container's flock owns the archive volume for the lifetime of this loop.
use crate::backup_plan;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, SystemTime};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub mod snapshot;

fn stamp(t: SystemTime) -> String {
    let t = OffsetDateTime::from(t);
    let ms = t.millisecond();
    let base = t.replace_nanosecond(0).unwrap().format(&Rfc3339).unwrap();
    base.replace('Z', &format!(".{ms:03}Z"))
}

fn read(path: &Path) -> io::Result<Value> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e),
    }
}

fn save(path: &Path, v: &Value) -> io::Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    f.write_all(&serde_json::to_vec(v)?)?;
    f.as_file()
        .set_permissions(fs::Permissions::from_mode(0o644))?;
    f.as_file().sync_all()?;
    f.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn tick(dir: &Path, now: &str, execute: impl FnOnce(u64) -> io::Result<bool>) -> io::Result<()> {
    let status = dir.join("status/latest.json");
    let request = dir.join("requested");
    let state = read(&status)?;
    let policy = read(&dir.join("policy.json"))?;
    let manual = request.try_exists()?;
    let input = json!({"policy":policy,"state":state,"manual":manual,"now":now});
    let Some(mut next) = backup_plan::plan(&input) else {
        return Ok(());
    };
    let days = match policy.get("retentionDays") {
        None => 14,
        Some(v) => v
            .as_u64()
            .filter(|d| (1..=365).contains(d))
            .ok_or_else(|| io::Error::other("invalid retention"))?,
    };
    if let Some(last) = state.get("lastSuccess") {
        next["lastSuccess"] = last.clone();
    }
    if next["scheduled"].is_null() {
        next.as_object_mut().unwrap().remove("scheduled");
    }
    next["startedAt"] = json!(now);
    next["finishedAt"] = Value::Null;
    next["outcome"] = json!("running");
    save(&status, &next)?;
    let result = execute(days);
    let finished = json!(stamp(SystemTime::now()));
    let outcome = if matches!(result, Ok(true)) {
        next["lastSuccess"] = finished.clone();
        "success"
    } else {
        eprintln!("Backup failed");
        "failed"
    };
    next["finishedAt"] = finished;
    next["outcome"] = json!(outcome);
    if next["trigger"] == "scheduled" {
        next["scheduled"]["outcome"] = json!(outcome);
    }
    save(&status, &next)?;
    if manual {
        remove(&request)?;
    }
    result.map(|_| ())
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn archive(name: &str) -> bool {
    let Some(s) = name
        .strip_prefix("cibo-")
        .and_then(|s| s.strip_suffix("Z.tar.gz.age"))
    else {
        return false;
    };
    s.len() == 15
        && s.bytes().enumerate().all(|(i, b)| {
            if i == 8 {
                b == b'T'
            } else {
                b.is_ascii_digit()
            }
        })
}

fn names(dir: &Path) -> io::Result<Vec<String>> {
    let mut result = Vec::new();
    for entry in fs::read_dir(dir)? {
        if let Ok(name) = entry?.file_name().into_string() {
            result.push(name);
        }
    }
    result.sort_unstable();
    Ok(result)
}

fn refresh(settings: &Path, archives: &Path) -> io::Result<()> {
    let inventory = settings.join("status/archives.json");
    let previous = read(&inventory)?;
    let mut last = previous["lastDeletion"].clone();
    let mut processed = Vec::new();
    for request in names(settings)? {
        let Some(name) = request.strip_prefix("delete-").filter(|n| archive(n)) else {
            continue;
        };
        let file = archives.join(name);
        let outcome = match file.symlink_metadata() {
            Ok(m) if m.is_file() && fs::remove_file(&file).is_ok() => "deleted",
            Err(e) if e.kind() == io::ErrorKind::NotFound => "absent",
            _ => "failed",
        };
        last = json!({"name":name,"outcome":outcome,"at":stamp(SystemTime::now())});
        processed.push(settings.join(request));
    }
    let mut files = Vec::new();
    let mut retained = HashSet::new();
    for name in names(archives)?.into_iter().rev().filter(|n| archive(n)) {
        let info = archives.join(&name).symlink_metadata()?;
        if info.is_file() {
            retained.insert(format!("{name}.json"));
            files.push(json!({"name":name,"size":info.len(),"at":stamp(info.modified()?)}));
        }
    }
    let current = json!({"files":files,"lastDeletion":last});
    if current != previous {
        save(&inventory, &current)?;
    }
    let coverage = settings.join("status/coverage");
    if coverage.try_exists()? {
        for name in names(&coverage)? {
            if name.strip_suffix(".json").is_some_and(archive) && !retained.contains(&name) {
                remove(&coverage.join(name))?;
            }
        }
    }
    for request in processed {
        remove(&request)?;
    }
    Ok(())
}

pub fn run() -> io::Result<()> {
    let settings = Path::new("/settings");
    let archives = Path::new("/archives");
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(archives.join(".worker"))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("backup volume already locked"))?;
    for name in names(archives)? {
        let stage = name
            .strip_prefix(".stage.")
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()));
        if stage || name == ".backup-lock" {
            let path = archives.join(name);
            if path.symlink_metadata()?.is_dir() {
                fs::remove_dir_all(path)?;
            } else {
                remove(&path)?;
            }
        }
    }
    loop {
        let result = tick(settings, &stamp(SystemTime::now()), |days| {
            Ok(Command::new("bash")
                .args([
                    "scripts/recovery/run-scheduled-backup.sh",
                    "-",
                    "/archives",
                    "/keys/recipients.txt",
                ])
                .arg(days.to_string())
                .env("CIBO_NATIVE_BACKUP", "true")
                .status()?
                .success())
        });
        if let Err(e) = result {
            eprintln!("Backup scheduler: {e}");
        }
        if let Err(e) = refresh(settings, archives) {
            eprintln!("Archive inventory: {e}");
        }
        std::thread::sleep(Duration::from_secs(30));
    }
}

pub fn coverage() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(2).collect();
    if args.len() != 3 || !archive(&args[2]) {
        return Err(io::Error::other("invalid coverage destination"));
    }
    let manifest = read(Path::new(&args[0]))?;
    let mut keys = Vec::new();
    for field in ["files", "versions"] {
        let rows = manifest[field]
            .as_array()
            .ok_or_else(|| io::Error::other("invalid manifest"))?;
        for row in rows {
            let id = row["storageId"]
                .as_u64()
                .filter(|id| *id > 0)
                .ok_or_else(|| io::Error::other("missing storage"))?;
            let key = row["key"]
                .as_str()
                .ok_or_else(|| io::Error::other("missing key"))?;
            keys.push(json!({"storageId":id,"key":key}));
        }
    }
    let directory = Path::new(&args[1]);
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut file, &keys)?;
    file.as_file().sync_all()?;
    file.persist(directory.join(format!("{}.json", args[2])))
        .map_err(|e| e.error)?;
    Ok(())
}

#[cfg(test)]
mod tests;
