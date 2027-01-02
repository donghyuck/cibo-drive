#!/bin/bash
set -euo pipefail
umask 077

if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
  echo 'Usage: run-scheduled-backup.sh SOURCE_ENV BACKUP_DIRECTORY AGE_RECIPIENT_FILE [RETENTION_DAYS]' >&2
  exit 2
fi

source_env="$1"
backup_dir="$2"
recipients="$3"
retention_days=${4-14}
if ! [[ $retention_days =~ ^[1-9][0-9]{0,2}$ ]] || (( retention_days > 365 )); then
  echo 'RETENTION_DAYS must be an integer from 1 to 365' >&2
  exit 2
fi
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
stage=
locked=false
failure_stage=initialization
cleanup() {
  code=$?
  trap - EXIT
  if [ -n "$stage" ]; then rm -rf -- "$stage"; fi
  if [ "$locked" = true ]; then rmdir "$backup_dir/.backup-lock"; fi
  if [ "$code" -ne 0 ]; then
    message="Cibo Drive backup failed ($failure_stage, exit $code). Check the backup log."
    printf '%s %s\n' "$stamp" "$message" >&2
    /usr/bin/logger -t cibo-drive-backup "$message" || true
    if [ -x /usr/bin/osascript ]; then
      if /usr/bin/osascript -e "display notification \"$message\" with title \"Cibo Drive backup failed\"" >/dev/null 2>&1; then
        echo 'macOS failure notification requested.' >&2
      else
        echo 'macOS notification unavailable. The failure was written to the system log.' >&2
      fi
    fi
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$source_env" != "-" ]; then test -r "$source_env"; fi
test -r "$recipients"
if [ "${CIBO_NATIVE_BACKUP:-}" = true ] && [ -n "${CIBO_BACKUP_BUCKET:-}" ]; then
  command -v node >/dev/null || { echo "OCI publication requires the remote worker image" >&2; exit 1; }
fi
mkdir -p -m 700 "$backup_dir"
mkdir "$backup_dir/.backup-lock"
locked=true
stage="$(mktemp -d "$backup_dir/.stage.XXXXXXXX")"
archive="cibo-$stamp.tar.gz.age"
script_dir="$(cd "$(dirname "$0")" && pwd)"

failure_stage=snapshot
if [ "${CIBO_NATIVE_BACKUP:-}" = true ] && [ "$source_env" = "-" ]; then
  cibo-rust-api --backup-snapshot "$stage/archive"
elif [ "$source_env" = "-" ]; then
  node "$script_dir/backup.mjs" "$stage/archive"
else
  node --env-file="$source_env" "$script_dir/backup.mjs" "$stage/archive"
fi
test -s "$stage/archive/manifest.json"
failure_stage=encryption
tar -C "$stage/archive" -czf - database.dump manifest.json objects |
  age -R "$recipients" -o "$stage/$archive"
test -s "$stage/$archive"
failure_stage=publication
mv -n "$stage/$archive" "$backup_dir/$archive"
test ! -e "$stage/$archive"
if [ -n "${CIBO_BACKUP_BUCKET:-}" ]; then
  failure_stage=remote-publication
  node "$script_dir/oci/offsite.mjs" publish "$backup_dir/$archive" "$retention_days"
fi
if [ -n "${CIBO_BACKUP_COVERAGE_DIR:-}" ]; then
  failure_stage=coverage
  if [ "${CIBO_NATIVE_BACKUP:-}" = true ] && [ "$source_env" = "-" ]; then
    cibo-rust-api --backup-coverage "$stage/archive/manifest.json" "$CIBO_BACKUP_COVERAGE_DIR" "$archive"
  else
    node "$script_dir/coverage.mjs" "$stage/archive/manifest.json" "$CIBO_BACKUP_COVERAGE_DIR" "$archive"
  fi
fi
failure_stage=retention
# Only expire completed archives from this job, after publishing a new one.
find "$backup_dir" -maxdepth 1 -type f -name 'cibo-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.tar.gz.age' \
  -mtime "+$((retention_days - 1))" -delete
printf '%s backup ready: %s\n' "$stamp" "$archive"
