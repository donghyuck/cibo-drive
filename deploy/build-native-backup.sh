#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:-local}
case "$target" in local|remote) ;; *) echo "Expected local or remote"; exit 2;; esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cargo build --manifest-path apps/rust-api/Cargo.toml --release --locked --bin cibo-rust-api
cp apps/rust-api/target/release/cibo-rust-api "$tmp/"
cp scripts/recovery/{run-scheduled-backup.sh,state.mjs} "$tmp/"
mkdir "$tmp/oci"
cp scripts/recovery/oci/{package.json,package-lock.json,offsite.mjs} "$tmp/oci/"
image="cibo-backup-native:$target"
docker build --target "$target" -f deploy/backup-native.Dockerfile -t "$image" "$tmp"
docker run --rm --network none --entrypoint bash "$image" -ec '
  command -v pg_dump age tar gzip find df
  echo "[]" | cibo-rust-api --backup-plan | grep -Fx "[]"
  if [[ $1 == local ]]; then ! command -v node; else node --input-type=module -e "import \"./scripts/recovery/oci/offsite.mjs\""; fi
' -- "$target"
