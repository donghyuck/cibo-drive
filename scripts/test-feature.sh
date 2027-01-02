#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  web)
    node scripts/check-structure.mjs
    npm run typecheck -w @cibo/web
    npm test -w @cibo/web ;;
  release)
    python3 deploy/tests/test_release_pressure.py
    python3 deploy/tests/test_resources.py ;;
  contracts)
    npm run build -w @cibo/api
    node scripts/load/surface.mjs --application
    cd apps/rust-api
    cargo test --locked --bin cibo-rust-api embedded_catalog_has_unique_tools_with_input_schemas ;;
  ''|*[!a-z_]*)
    echo 'Expected web, release, contracts or a Rust feature directory' >&2
    exit 2 ;;
  *)
    cd apps/rust-api
    test -d "src/features/$1" || { echo "Unknown feature: $1" >&2; exit 2; }
    filter="features::$1::"
    tests=$(cargo test --locked --bin cibo-rust-api "$filter" -- --list)
    if ! grep -q ': test$' <<<"$tests"; then
      echo 'No feature unit tests. Running the complete binary suite.' >&2
      filter=''
    fi
    cargo test --locked --bin cibo-rust-api "$filter" ;;
esac
