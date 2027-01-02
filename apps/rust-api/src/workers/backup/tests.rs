use super::*;
use std::os::unix::fs::symlink;

#[test]
fn manual_failure_keeps_the_last_completed_schedule() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    fs::create_dir(dir.join("status")).unwrap();
    save(
        &dir.join("policy.json"),
        &json!({
            "enabled":true,"time":"03:00","frequency":"daily",
            "changedAt":"2026-11-28T00:00:00Z","retentionDays":9
        }),
    )
    .unwrap();
    let file = dir.join("status/latest.json");
    let request = dir.join("requested");
    fs::write(&request, "").unwrap();
    tick(dir, "2026-11-30T18:00:00Z", |days| {
        assert_eq!(days, 9);
        assert_eq!(read(&file)?["outcome"], "running");
        Ok(true)
    })
    .unwrap();
    let first = read(&file).unwrap();
    assert!(!request.exists());
    fs::write(&request, "").unwrap();
    tick(dir, "2026-11-30T18:01:00Z", |_| Ok(false)).unwrap();
    let failed = read(&file).unwrap();
    assert_eq!(failed["outcome"], "failed");
    assert_eq!(failed["lastSuccess"], first["lastSuccess"]);
    assert_eq!(failed["scheduled"], first["scheduled"]);
    tick(dir, "2026-11-30T18:20:00Z", |_| panic!("duplicate run")).unwrap();
}

#[test]
fn archive_deletion_is_limited_to_regular_files_and_known_names() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let files = dir.join("archives");
    let coverage = dir.join("status/coverage");
    fs::create_dir_all(&coverage).unwrap();
    fs::create_dir(&files).unwrap();
    let name = "cibo-20260101T000000Z.tar.gz.age";
    let link = "cibo-20260102T000000Z.tar.gz.age";
    fs::write(files.join(name), "data").unwrap();
    fs::write(files.join("other"), "keep").unwrap();
    symlink(files.join("other"), files.join(link)).unwrap();
    fs::write(coverage.join(format!("{name}.json")), "[]").unwrap();
    fs::write(dir.join(format!("delete-{link}")), "").unwrap();
    fs::write(dir.join("delete-other"), "").unwrap();
    refresh(dir, &files).unwrap();
    let inventory = read(&dir.join("status/archives.json")).unwrap();
    assert_eq!(inventory["lastDeletion"]["outcome"], "failed");
    assert_eq!(inventory["files"][0]["size"], 4);
    assert!(files.join(link).exists());
    assert!(files.join("other").exists());
    fs::write(dir.join(format!("delete-{name}")), "").unwrap();
    refresh(dir, &files).unwrap();
    assert!(!files.join(name).exists());
    assert!(!coverage.join(format!("{name}.json")).exists());
}

#[tokio::test]
async fn rejects_invalid_object_keys_before_opening_storage() {
    let tmp = tempfile::tempdir().unwrap();
    let mut row = json!({"storageId":1,"key":"../outside"});
    assert!(snapshot::download(
        &reqwest::Client::new(),
        tmp.path(),
        &mut row,
        &Default::default()
    )
    .await
    .is_err());
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
}
